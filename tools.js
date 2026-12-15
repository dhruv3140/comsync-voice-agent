// tools.js — the tool layer.
//
// Every planner (the deterministic one and both LLM planners) calls tools
// through runTool(), so behaviour is identical whichever engine runs the turn.
// Each tool takes a plain object of arguments and returns JSON-serialisable
// data. Failures are thrown as ToolError and shown to the user as a failed
// tool call, not swallowed.

// Mock data, deliberately small and clearly fake. A real deployment would
// point this at the store's order service.
const ORDER_BOOK = {
  '1042': {
    item: 'Studio headphones',
    status: 'Shipped',
    carrier: 'Delhivery',
    eta: '16 Dec, by 7 PM',
    total: 'INR 4,499',
  },
  '2087': {
    item: 'Mechanical keyboard',
    status: 'Packed',
    carrier: 'Not assigned yet',
    eta: '17-18 Dec',
    total: 'INR 3,299',
  },
  '3311': {
    item: 'USB-C dock',
    status: 'Delivered',
    carrier: 'Blue Dart',
    eta: 'Delivered 12 Dec, 2:14 PM',
    total: 'INR 6,750',
  },
  '4420': {
    item: 'Laptop stand',
    status: 'Payment failed',
    carrier: 'Not assigned yet',
    eta: 'Waiting on payment',
    total: 'INR 1,199',
  },
};

export class ToolError extends Error {}

const TIMEZONE_ALIASES = {
  ist: 'Asia/Kolkata',
  india: 'Asia/Kolkata',
  bangalore: 'Asia/Kolkata',
  bengaluru: 'Asia/Kolkata',
  mumbai: 'Asia/Kolkata',
  delhi: 'Asia/Kolkata',
  pune: 'Asia/Kolkata',
  indore: 'Asia/Kolkata',
  utc: 'UTC',
  gmt: 'UTC',
  london: 'Europe/London',
  berlin: 'Europe/Berlin',
  paris: 'Europe/Paris',
  'new york': 'America/New_York',
  nyc: 'America/New_York',
  'san francisco': 'America/Los_Angeles',
  'bay area': 'America/Los_Angeles',
  'los angeles': 'America/Los_Angeles',
  seattle: 'America/Los_Angeles',
  tokyo: 'Asia/Tokyo',
  singapore: 'Asia/Singapore',
  dubai: 'Asia/Dubai',
  sydney: 'Australia/Sydney',
};

function resolveTimezone(raw) {
  const input = String(raw || '').trim();
  if (!input) return 'Asia/Kolkata';
  const key = input.toLowerCase();
  if (TIMEZONE_ALIASES[key]) return TIMEZONE_ALIASES[key];
  try {
    // Throws RangeError for an unknown zone, which is exactly the validation
    // we want.
    new Intl.DateTimeFormat('en-GB', { timeZone: input }).format(new Date());
    return input;
  } catch {
    throw new ToolError(
      `Unknown timezone "${input}". Try an IANA name like Asia/Kolkata or a city like London.`,
    );
  }
}

function lookup_order({ order_id }) {
  const id = String(order_id == null ? '' : order_id)
    .replace(/[^0-9]/g, '');
  if (!id) throw new ToolError('order_id must contain digits, for example "1042".');
  const order = ORDER_BOOK[id];
  if (!order) {
    return {
      found: false,
      order_id: id,
      known_order_ids: Object.keys(ORDER_BOOK),
    };
  }
  return { found: true, order_id: id, ...order };
}

function current_time({ timezone }) {
  const zone = resolveTimezone(timezone);
  const now = new Date();
  const dateTime = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(now);
  const offset =
    new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      timeZoneName: 'shortOffset',
    })
      .formatToParts(now)
      .find((p) => p.type === 'timeZoneName')?.value || '';
  return { timezone: zone, local_time: dateTime, utc_offset: offset, iso_utc: now.toISOString() };
}

// --- calculator -------------------------------------------------------------
// A tiny recursive-descent parser. No eval(), so a model cannot smuggle code
// in through the expression argument.

function tokenize(source) {
  const tokens = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === ' ') {
      i += 1;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let num = '';
      while (i < source.length && /[0-9.]/.test(source[i])) {
        num += source[i];
        i += 1;
      }
      const value = Number(num);
      if (!Number.isFinite(value)) throw new ToolError(`"${num}" is not a number.`);
      tokens.push({ type: 'number', value });
      continue;
    }
    if ('+-*/^%()'.includes(ch)) {
      tokens.push({ type: ch });
      i += 1;
      continue;
    }
    throw new ToolError(`Unsupported character "${ch}" in the expression.`);
  }
  return tokens;
}

function parseExpression(tokens) {
  let pos = 0;
  const peek = () => tokens[pos];
  const take = (type) => {
    if (peek() && peek().type === type) return tokens[pos++];
    return null;
  };

  function expression() {
    let left = term();
    for (;;) {
      const op = take('+') || take('-');
      if (!op) return left;
      const right = term();
      left = op.type === '+' ? left + right : left - right;
    }
  }

  function term() {
    let left = power();
    for (;;) {
      const op = take('*') || take('/') || take('%');
      if (!op) return left;
      const right = power();
      if ((op.type === '/' || op.type === '%') && right === 0) {
        throw new ToolError('Division by zero.');
      }
      if (op.type === '*') left *= right;
      else if (op.type === '/') left /= right;
      else left %= right;
    }
  }

  function power() {
    const base = unary();
    const op = take('^');
    if (!op) return base;
    // Right-associative: 2^3^2 === 2^(3^2)
    return Math.pow(base, power());
  }

  function unary() {
    const minus = take('-');
    if (minus) return -unary();
    const plus = take('+');
    if (plus) return unary();
    return primary();
  }

  function primary() {
    const num = take('number');
    if (num) return num.value;
    if (take('(')) {
      const value = expression();
      if (!take(')')) throw new ToolError('Missing a closing bracket.');
      return value;
    }
    throw new ToolError('The expression ended where a number or "(" was expected.');
  }

  const value = expression();
  if (pos !== tokens.length) throw new ToolError('Unexpected trailing input in the expression.');
  return value;
}

function calculator({ expression }) {
  const source = String(expression == null ? '' : expression).trim();
  if (!source) throw new ToolError('expression is required, for example "4500*0.18".');
  if (source.length > 200) throw new ToolError('Expression is too long (200 characters max).');
  if (!/[0-9]/.test(source)) throw new ToolError('The expression has no numbers in it.');
  const value = parseExpression(tokenize(source));
  if (!Number.isFinite(value)) throw new ToolError('That expression does not produce a finite number.');
  const rounded = Math.round(value * 1e10) / 1e10;
  return { expression: source, result: rounded };
}

// --- registry ---------------------------------------------------------------

export const toolSpecs = [
  {
    name: 'lookup_order',
    description:
      'Look up a store order by its order number. Returns the item, status, carrier, delivery estimate and total, or found:false with the order numbers that exist.',
    parameters: {
      type: 'object',
      properties: {
        order_id: { type: 'string', description: 'The order number, digits only, e.g. "1042".' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'calculator',
    description:
      'Evaluate one arithmetic expression. Supports + - * / % ^ and brackets. Use it for any arithmetic instead of doing the maths yourself.',
    parameters: {
      type: 'object',
      properties: {
        expression: {
          type: 'string',
          description: 'The expression to evaluate, e.g. "4500*0.18" or "(1200+350)/3".',
        },
      },
      required: ['expression'],
    },
  },
  {
    name: 'current_time',
    description:
      'The current local date and time in a timezone. Accepts an IANA name such as Asia/Kolkata or a city name such as London.',
    parameters: {
      type: 'object',
      properties: {
        timezone: { type: 'string', description: 'Timezone or city, e.g. "Asia/Kolkata" or "London".' },
      },
      required: ['timezone'],
    },
  },
];

const implementations = { lookup_order, calculator, current_time };

export const toolNames = Object.keys(implementations);

export async function runTool(name, args) {
  const impl = implementations[name];
  if (!impl) throw new ToolError(`There is no tool called "${name}".`);
  const safeArgs = args && typeof args === 'object' ? args : {};
  return impl(safeArgs);
}

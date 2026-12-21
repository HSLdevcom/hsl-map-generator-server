// Minimal line logger: "<time> LEVEL [scope] message key=value ...", one line per event so that
// entries stay greppable in the container logs.

// Error messages and response bodies can quote a URL with an API key in it.
const SECRET_IN_TEXT = /((?:key|token|secret|password|\bsig)=)[^&\s"']+/gi;

function redactText(text) {
  return text.replace(SECRET_IN_TEXT, '$1REDACTED');
}

function formatValue(value) {
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  const text = redactText(value instanceof Error ? value.message : String(value));
  return /^[^\s"=]+$/.test(text) ? text : JSON.stringify(text);
}

function formatFields(fields = {}) {
  return Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([name, value]) => ` ${name}=${formatValue(value)}`)
    .join('');
}

function write(level, scope, message, fields) {
  const line = `${new Date().toISOString()} ${level} [${scope}] ${redactText(message)}${formatFields(fields)}`;
  // eslint-disable-next-line no-console
  (level === 'INFO' ? console.log : console.error)(line);
}

function createLogger(scope) {
  return {
    info: (message, fields) => write('INFO', scope, message, fields),
    warn: (message, fields) => write('WARN', scope, message, fields),
    error: (message, fields) => write('ERROR', scope, message, fields),
  };
}

module.exports = { createLogger, formatFields };

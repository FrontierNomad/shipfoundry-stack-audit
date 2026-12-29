export function cliFailure(error, generic) {
  if (error?.message?.includes('HTTP 429')) return error.message;
  let reason = 'an unexpected error occurred';
  if (error instanceof SyntaxError) {
    reason = 'a JSON input file could not be parsed';
  } else if (typeof error?.code === 'string') {
    reason = `a file could not be read (${error.code})`;
  } else if (error instanceof TypeError) {
    reason = 'the input data had an unexpected shape';
  } else if (error instanceof Error && error.constructor === Error) {
    reason = error.message;
  }
  return `${generic} ${reason.replace(/[\r\n]+/g, ' ')}`;
}

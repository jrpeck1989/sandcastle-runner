/** POSIX single-quote escaping for shell commands. */
export const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Level[] = ['debug', 'info', 'warn', 'error'];
let threshold = ORDER.indexOf((process.env.MEDIA_LOG as Level) || 'info');
if (threshold < 0) threshold = 1;

/** Titles and names come from strangers: no line breaks or terminal codes in the log. */
export const clean = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 500);

function write(level: Level, area: string, text: string): void {
  if (ORDER.indexOf(level) < threshold) return;
  const line = `${new Date().toISOString()} ${level} ${area}: ${clean(text)}\n`;
  (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(line);
}

export const logger = (area: string) => ({
  debug: (text: string) => write('debug', area, text),
  info: (text: string) => write('info', area, text),
  warn: (text: string) => write('warn', area, text),
  error: (text: string) => write('error', area, text)
});

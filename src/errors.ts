/** An error a client may see: the code is part of the protocol, the text is for the log. */
export class MediaError extends Error {
  readonly code: string;
  constructor(code: string, message = code) {
    super(message);
    this.code = code;
  }
}
export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

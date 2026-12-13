export interface Io {
  out(message: string): void;
  err(message: string): void;
}

export const consoleIo: Io = {
  out: (message) => console.log(message),
  err: (message) => console.error(message),
};

import type { Io } from "../io.ts";

export function sync(io: Io): number {
  io.out("sync: not implemented yet (test message)");
  return 0;
}

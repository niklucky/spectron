import { nanoid } from "nanoid";

/** Application-owned IDs use NanoID's URL-safe alphabet and 21-character size. */
export const applicationIdPattern = /^[A-Za-z0-9_-]{21}$/;

/**
 * A new ID never starts with a dash, so a command line does not take it for
 * an option. IDs made before this rule may: one in 64 does.
 */
export function createId(): string {
  let id = nanoid(21);
  while (id.startsWith("-")) id = nanoid(21);
  return id;
}

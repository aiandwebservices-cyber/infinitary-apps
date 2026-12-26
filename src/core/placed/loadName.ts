import { z } from "zod";

/** The name runs share to start one at a time on one computer; short and plain, since a shell passes it. */
export const loadNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);

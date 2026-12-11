// Types for kernel.mjs, which `bun run build:kernel` compiles from main.bend.
// Values cross as {$: "SPEC.Name", ...fields}; Nat is a JS number, Bool a JS boolean,
// and a List is {$: "Cons", head, tail} or {$: "Nil"}. Use ../kernel.ts, not this module.
declare const kernel: Readonly<Record<string, ((...args: unknown[]) => unknown) | undefined>>;
export default kernel;

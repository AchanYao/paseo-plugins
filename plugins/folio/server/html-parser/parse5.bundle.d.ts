// Minimal ambient declarations for the checked-in parse5 bundle (see build-parse5-bundle.mjs).
export function parse(html: string, options?: Record<string, unknown>): unknown;
export function parseFragment(fragmentContext: unknown, html: string, options?: Record<string, unknown>): unknown;
export function serialize(node: unknown, options?: Record<string, unknown>): string;
export function serializeOuter(node: unknown, options?: Record<string, unknown>): string;

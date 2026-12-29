import { expect, it } from "vitest";
import { buildStaticPreview } from "../server/static-preview.js";

it("keeps quoted delimiters as text and emits only the normalized stylesheet", () => {
  const preview = buildStaticPreview('<style>/* note */ p::before { content: "/*" "*/"; color: red }</style><p>Preview</p>');
  expect(preview).toContain('p::before { content: "/*" "*/"; color: red }');
  expect(preview).not.toContain("/* note */");
});

it.each(["src(example)", "image(example)", "attr(example)"])(
  "declines remotely sourced HTML with unapproved CSS function %s",
  (value) => {
    expect(() => buildStaticPreview(`<style>p { background-image: ${value} }</style><p>Preview</p>`))
      .toThrow(expect.objectContaining({ code: "unsafe_style" }));
    expect(() => buildStaticPreview(`<p style="background-image: ${value}">Preview</p>`))
      .toThrow(expect.objectContaining({ code: "unsafe_style" }));
  },
);

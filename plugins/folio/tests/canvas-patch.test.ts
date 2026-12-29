import { describe, expect, it } from "vitest";
import { applyCanvasPatch } from "../server/canvas/patch.js";

describe("applyCanvasPatch", () => {
  it("applies sequential targeted edits cleanly", () => {
    const base = `<div data-canvas-id="hero"><h1>Old Title</h1><button>Try</button></div>`;
    const res = applyCanvasPatch({
      currentHtml: base,
      edits: [
        { search: "<h1>Old Title</h1>", replace: "<h1>New Title</h1>" },
        { search: "<button>Try</button>", replace: "<button class='cta'>Start 14-day trial</button>" },
      ],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.html).toBe(`<div data-canvas-id="hero"><h1>New Title</h1><button class='cta'>Start 14-day trial</button></div>`);
    expect(res.appliedEdits).toBe(2);
    expect(res.mode).toBe("edits");
  });

  it("rejects missing search snippet without mutating HTML", () => {
    const res = applyCanvasPatch({
      currentHtml: "<div>Hello</div>",
      edits: [{ search: "<span>Missing</span>", replace: "<span>Found</span>" }],
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.message).toContain("未找到");
  });

  it("rejects ambiguous multiple matches unless replaceAll is true", () => {
    const html = "<button>Go</button><button>Go</button>";
    const strict = applyCanvasPatch({
      currentHtml: html,
      edits: [{ search: "<button>Go</button>", replace: "<button>Run</button>" }],
    });
    expect(strict.ok).toBe(false);
    if (!strict.ok) {
      expect(strict.message).toContain("2 处");
    }

    const all = applyCanvasPatch({
      currentHtml: html,
      edits: [{ search: "<button>Go</button>", replace: "<button>Run</button>", replaceAll: true }],
    });
    expect(all.ok).toBe(true);
    if (all.ok) {
      expect(all.html).toBe("<button>Run</button><button>Run</button>");
    }
  });

  it("supports explicit full html replacement and enforces size limit", () => {
    const replaced = applyCanvasPatch({
      currentHtml: "<div>v1</div>",
      html: "<div>v2</div>",
    });
    expect(replaced.ok).toBe(true);
    if (replaced.ok) {
      expect(replaced.mode).toBe("replace");
      expect(replaced.html).toBe("<div>v2</div>");
    }

    const oversized = applyCanvasPatch({
      currentHtml: "<div>v1</div>",
      html: "x".repeat(2 * 1024 * 1024 + 10),
    });
    expect(oversized.ok).toBe(false);
  });

  it("rejects calls that specify neither edits nor html, or both at once", () => {
    expect(applyCanvasPatch({ currentHtml: "<div>v1</div>" }).ok).toBe(false);
    expect(
      applyCanvasPatch({
        currentHtml: "<div>v1</div>",
        html: "<div>v2</div>",
        edits: [{ search: "v1", replace: "v2" }],
      }).ok,
    ).toBe(false);
  });
});

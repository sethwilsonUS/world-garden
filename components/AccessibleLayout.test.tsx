import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AccessibleLayout } from "./AccessibleLayout";

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
}));

vi.mock("./ThemeToggle", () => ({
  ThemeToggle: () => createElement("button", null, "Theme"),
}));

describe("AccessibleLayout", () => {
  it("distinguishes new synthetic narration from OpenAI writing", () => {
    const markup = renderToStaticMarkup(
      createElement(
        AccessibleLayout,
        null,
        createElement("div", null, "Content"),
      ),
    );

    expect(markup).toContain(
      "Microsoft Edge TTS provides the synthetic voice for new audio.",
    );
    expect(markup).toContain("OpenAI helps write Trending briefs.");
    expect(markup).toContain("Wikipedia");
    expect(markup).toContain(
      "not endorsed by or affiliated with the Wikimedia Foundation",
    );
    expect(markup).toContain(
      "min-h-[calc(100svh_-_var(--site-header-height,48px))]",
    );
  });
});

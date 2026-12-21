import { describe, expect, it } from "vitest";
import {
  FEATURED_SHOW_ARTWORK_VERSION,
  TRENDING_SHOW_ARTWORK_VERSION,
  getFeaturedPodcastEpisodeArtworkUrl,
  getFeaturedPodcastItemArtworkUrl,
  getPodcastArtworkUrl,
  getPodcastDescription,
  getPodcastExcerpt,
  getPodcastSiteUrl,
  getTrendingPodcastEpisodeArtworkUrl,
  getTrendingPodcastItemArtworkUrl,
  getTrendingPodcastShowArtworkUrl,
  getTrendingEpisodeDescription,
  getWikipediaEpisodeDescription,
} from "./podcast-feed";

describe("getPodcastDescription", () => {
  it("returns only the first paragraph", () => {
    expect(
      getPodcastDescription("First paragraph.\n\nSecond paragraph.\n\nThird."),
    ).toBe("First paragraph.");
  });

  it("trims single-paragraph text", () => {
    expect(getPodcastDescription("  One paragraph only.  ")).toBe(
      "One paragraph only.",
    );
  });

  it("returns an empty string for empty input", () => {
    expect(getPodcastDescription("")).toBe("");
    expect(getPodcastDescription(null)).toBe("");
  });
});

describe("getPodcastExcerpt", () => {
  it("returns the first sentence when the paragraph is long", () => {
    expect(
      getPodcastExcerpt(
        "First sentence is compact. Second sentence keeps going with extra detail that should not be needed in a short podcast description.",
        80,
      ),
    ).toBe("First sentence is compact.");
  });

  it("truncates long text without a short first sentence", () => {
    const excerpt = getPodcastExcerpt(
      "This is a very long sentence without an early stop that keeps going and going until it needs to be clipped for display in a compact UI.",
      70,
    );

    expect(excerpt.endsWith("…")).toBe(true);
    expect(excerpt.length).toBeLessThanOrEqual(70);
  });
});

describe("podcast provenance descriptions", () => {
  it("includes the exact Wikipedia revision and license for article audio", () => {
    const description = getWikipediaEpisodeDescription({
      summary: "An episode summary.",
      wikiPageId: "42",
      revisionId: "123456",
    });

    expect(description).toContain("oldid=123456");
    expect(description).toContain("CC BY-SA 4.0");
    expect(description).toContain("not endorsed by or affiliated");
  });

  it("distinguishes OpenAI writing from synthetic speech across Trending voices", () => {
    const description = getTrendingEpisodeDescription("Today in context.");

    expect(description).toContain("used OpenAI to write this briefing");
    expect(description).toContain("The voice is synthetic");
    expect(description).toContain("not written by Wikipedia");
    expect(description).toContain("not endorsed by or affiliated with the Wikimedia Foundation");
    expect(description).not.toMatch(/Marin|Aria|Edge TTS/);
    expect(description).toContain("may contain errors");
  });
});

describe("getPodcastSiteUrl", () => {
  it("prefers NEXT_PUBLIC_SITE_URL when present", () => {
    process.env.NEXT_PUBLIC_SITE_URL = "https://curiogarden.org/";

    expect(getPodcastSiteUrl("http://localhost:3000")).toBe(
      "https://curiogarden.org",
    );

    delete process.env.NEXT_PUBLIC_SITE_URL;
  });

  it("falls back to the provided origin and trims trailing slashes", () => {
    expect(getPodcastSiteUrl("http://localhost:3000/")).toBe(
      "http://localhost:3000",
    );
  });
});

describe("getPodcastArtworkUrl", () => {
  it("builds a stable absolute artwork URL", () => {
    expect(getPodcastArtworkUrl("https://curiogarden.org/")).toBe(
      `https://curiogarden.org/api/podcast/artwork?v=${FEATURED_SHOW_ARTWORK_VERSION}`,
    );
  });
});

describe("getFeaturedPodcastEpisodeArtworkUrl", () => {
  it("builds an episode-specific featured artwork URL", () => {
    expect(
      getFeaturedPodcastEpisodeArtworkUrl(
        "https://curiogarden.org/",
        "episode123",
      ),
    ).toBe("https://curiogarden.org/api/podcast/artwork/episode123");
  });
});

describe("getFeaturedPodcastItemArtworkUrl", () => {
  it("prefers the stored artwork url when an episode id exists", () => {
    expect(
      getFeaturedPodcastItemArtworkUrl(
        {
          artworkUrl: "https://cdn.example.com/featured.png",
          imageUrl: "https://images.example.com/article.png",
          episodeId: "episode123",
        },
        "https://curiogarden.org/",
      ),
    ).toBe("https://cdn.example.com/featured.png");
  });

  it("falls back to the stored artwork url when no episode id exists", () => {
    expect(
      getFeaturedPodcastItemArtworkUrl(
        {
          artworkUrl: "https://cdn.example.com/featured.png",
          imageUrl: "https://images.example.com/article.png",
        },
        "https://curiogarden.org/",
      ),
    ).toBe("https://cdn.example.com/featured.png");
  });

  it("falls back to the direct article image when stored artwork is missing", () => {
    expect(
      getFeaturedPodcastItemArtworkUrl(
        {
          imageUrl: "https://images.example.com/article.png",
          episodeId: "episode123",
        },
        "https://curiogarden.org/",
      ),
    ).toBe("https://images.example.com/article.png");
  });
});

describe("getTrendingPodcastShowArtworkUrl", () => {
  it("builds the trending show artwork URL", () => {
    expect(getTrendingPodcastShowArtworkUrl("https://curiogarden.org/")).toBe(
      `https://curiogarden.org/api/podcast/trending/artwork?v=${TRENDING_SHOW_ARTWORK_VERSION}`,
    );
  });
});

describe("getTrendingPodcastEpisodeArtworkUrl", () => {
  it("builds an episode-specific trending artwork URL", () => {
    expect(
      getTrendingPodcastEpisodeArtworkUrl("https://curiogarden.org/", "brief123"),
    ).toBe(
      "https://curiogarden.org/api/podcast/trending/artwork/brief123",
    );
  });
});

describe("getTrendingPodcastItemArtworkUrl", () => {
  it("prefers the stored artwork url when a brief id exists", () => {
    expect(
      getTrendingPodcastItemArtworkUrl(
        {
          artworkItems: [{ title: "Lead", imageUrl: "https://images.example.com/lead.png" }],
          artworkUrl: "https://cdn.example.com/brief.png",
          imageUrls: ["https://images.example.com/first.png"],
          briefId: "brief123",
        },
        "https://curiogarden.org/",
      ),
    ).toBe("https://cdn.example.com/brief.png");
  });

  it("falls back to artwork item images before legacy image urls", () => {
    expect(
      getTrendingPodcastItemArtworkUrl(
        {
          artworkItems: [{ title: "Lead", imageUrl: "https://images.example.com/lead.png" }],
          briefId: "brief123",
        },
        "https://curiogarden.org/",
      ),
    ).toBe("https://images.example.com/lead.png");
  });

  it("falls back to legacy image urls when artwork items are missing", () => {
    expect(
      getTrendingPodcastItemArtworkUrl(
        {
          imageUrls: ["", "https://images.example.com/first.png"],
        },
        "https://curiogarden.org/",
      ),
    ).toBe("https://images.example.com/first.png");
  });

  it("falls back to the stable episode artwork route when no images exist", () => {
    expect(
      getTrendingPodcastItemArtworkUrl(
        {
          briefId: "brief123",
        },
        "https://curiogarden.org/",
      ),
    ).toBe("https://curiogarden.org/api/podcast/trending/artwork/brief123");
  });

  it("falls back to the show artwork route when no episode data is available", () => {
    expect(
      getTrendingPodcastItemArtworkUrl({}, "https://curiogarden.org/"),
    ).toBe(
      `https://curiogarden.org/api/podcast/trending/artwork?v=${TRENDING_SHOW_ARTWORK_VERSION}`,
    );
  });
});

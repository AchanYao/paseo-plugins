import { describe, expect, it } from "vitest";
import { matchingConfigToken, selectToken } from "../shared/token.js";
import { validateSettingsDraft } from "../shared/url.js";

describe("selectToken", () => {
  it("prefers the plugin env, then FOLIO_TOKEN, then settings, then config", () => {
    expect(selectToken({
      pluginEnv: "  plugin-token  ",
      folioEnv: "folio-token",
      savedToken: "saved-token",
      configToken: "config-token",
    })).toEqual({ token: "plugin-token", source: "plugin_env" });

    expect(selectToken({
      pluginEnv: " \n ",
      folioEnv: "folio-token",
      savedToken: "saved-token",
      configToken: "config-token",
    })).toEqual({ token: "folio-token", source: "folio_env" });

    expect(selectToken({
      folioEnv: "",
      savedToken: "saved-token",
      configToken: "config-token",
    })).toEqual({ token: "saved-token", source: "settings" });

    expect(selectToken({ configToken: "config-token" })).toEqual({ token: "config-token", source: "config" });
    expect(selectToken({})).toBeNull();
  });
});

describe("matchingConfigToken", () => {
  it("accepts a config token only when baseUrl matches the site or the health URL", () => {
    const config = { baseUrl: "http://127.0.0.1:47321/", token: " local-token \n" };
    expect(matchingConfigToken(config, "http://127.0.0.1:47321", "http://127.0.0.1:47321")).toBe("local-token");
    expect(matchingConfigToken(config, "https://example.com/folio", "http://127.0.0.1:47321")).toBe("local-token");
    expect(matchingConfigToken(config, "https://example.com/folio", "https://example.com/folio")).toBeNull();
    expect(matchingConfigToken({ baseUrl: "ftp://example.com", token: "local-token" }, "http://127.0.0.1:47321", "http://127.0.0.1:47321")).toBeNull();
    expect(matchingConfigToken({ baseUrl: "http://127.0.0.1:47321", token: "bad\ntoken" }, "http://127.0.0.1:47321", "http://127.0.0.1:47321")).toBeNull();
    expect(matchingConfigToken(null, "http://127.0.0.1:47321", "http://127.0.0.1:47321")).toBeNull();
  });
});

describe("settings token draft", () => {
  it("trims a token and rejects a newline", () => {
    expect(validateSettingsDraft({ url: "", healthUrl: "", token: "  abc  " })).toEqual({
      ok: true,
      url: "",
      healthUrl: "",
      token: "abc",
    });
    expect(validateSettingsDraft({ url: "", healthUrl: "", token: "ab\ncd" })).toEqual({
      ok: false,
      message: "访问令牌不能包含换行。",
    });
  });
});

import { randomUUID } from "node:crypto";
import { ConfigError, type Config } from "../config.js";
import type { Queryable } from "../../../database/src/types.js";
import { parseGroup, testModelConnection } from "./service-settings.js";
import { WriteQueue } from "../storage.js";

type Model = Config["pi"];
type Profile = { id: string; model: Model };
export class Models {
  private profiles: Profile[] = [];
  private queue = new WriteQueue();
  fallback = "";
  constructor(
    private db: Queryable,
    private active: Config,
    private activate: (model: Model) => Promise<void>,
  ) {}
  async load() {
    const { rows } = await this.db.query<{ config: { profiles: Profile[]; fallback: string } }>(
      "SELECT config FROM larkmesh.service_config WHERE section='model_profiles'",
    );
    if (rows[0]) {
      this.profiles = rows[0].config.profiles;
      this.fallback = rows[0].config.fallback;
    }
  }
  list() {
    return {
      profiles: this.profiles.map(({ id, model: { apiKey, ...rest } }) => ({ id, ...rest, hasKey: !!apiKey })),
      fallback: this.fallback,
    };
  }
  get(id: string) {
    if (!id) return this.active.pi;
    const profile = this.profiles.find((p) => p.id === id);
    if (!profile) throw new ConfigError("模型不存在");
    return profile.model;
  }
  update(action: string, id: string, input: Record<string, unknown>) {
    return this.queue.run("models", async () => {
      const previous = id ? this.get(id) : undefined;
      let profiles = this.profiles.filter((p) => p.id !== id);
      let fallback = this.fallback;
      let activate: Model | undefined;
      if (action === "fallback") {
        profiles = this.profiles;
        fallback = id;
      } else if (action === "remove") {
        if (fallback === id) fallback = "";
      } else if (action === "default" && previous) {
        activate = previous;
        profiles = this.profiles;
      } else {
        const saved = previous && previous.baseUrl === input.baseUrl ? previous : undefined;
        const model = parseGroup("model", { ...input, enabled: true }, saved) as Model;
        if (action === "test") return testModelConnection(model, fetch);
        if (action === "discover") {
          const anthropic = model.api === "anthropic-messages";
          const headers: Record<string, string> = anthropic
            ? { "x-api-key": model.apiKey!, "anthropic-version": "2023-06-01" }
            : { Authorization: "Bearer " + model.apiKey };
          const response = await fetch(model.baseUrl + (anthropic ? "/v1/models" : "/models"), {
            headers,
            redirect: "error",
            signal: AbortSignal.timeout(10000),
          });
          if (!response.ok) throw new ConfigError("提供方未返回模型列表，请手动填入 ID");
          const result = (await response.json()) as { data: { id: string }[] };
          return { ids: result.data.map((m) => m.id).slice(0, 500) };
        }
        if (action !== "save" && action !== "enable") throw new ConfigError("未知操作");
        id ||= randomUUID();
        profiles.push({ id, model });
        if (action === "enable") activate = model;
      }
      if (activate) {
        if (fallback === id) fallback = "";
        const old = this.active.pi;
        if (
          old.enabled &&
          !profiles.some(
            (p) => p.model.modelId === old.modelId && p.model.baseUrl === old.baseUrl && p.model.apiKey === old.apiKey,
          )
        ) {
          profiles.push({ id: randomUUID(), model: old });
        }
      }
      await this.db.query(
        `INSERT INTO larkmesh.service_config(section, config) VALUES ('model_profiles',$1)
        ON CONFLICT(section) DO UPDATE SET config=excluded.config,revision=service_config.revision+1,updated_at=now()`,
        [{ profiles, fallback }],
      );
      this.profiles = profiles;
      this.fallback = fallback;
      if (activate) await this.activate(activate);
      return this.list();
    });
  }
}

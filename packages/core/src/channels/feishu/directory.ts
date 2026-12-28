import type { FeishuGateway } from "./client.js";
import { segment } from "./resources.js";

interface FeishuUser {
  openId: string;
  name: string;
}

type DirectoryUser = {
  open_id?: string;
  name?: string;
  en_name?: string;
  nickname?: string;
  email?: string;
  enterprise_email?: string;
};
type Page<T> = { items?: T[]; has_more?: boolean; page_token?: string };
type DirectorySnapshot = {
  users: Map<string, { user: FeishuUser; names: Set<string> }>;
  warnings: string[];
};
export interface FeishuUserSearch {
  users: FeishuUser[];
  totalMatches: number;
  scannedUsers: number;
  complete: boolean;
  truncated: boolean;
  warnings: string[];
}

/** 统一全半角、大小写和空白以便匹配名称。 */
const normalized = (value: string) => value.normalize("NFKC").replace(/\s+/g, "").toLocaleLowerCase();

/** 按应用授权范围加载通讯录；缓存只存在当前进程，不写入共享记忆或磁盘。 */
export class FeishuDirectory {
  private cached?: { snapshot: DirectorySnapshot; expiresAt: number };
  private loading?: Promise<DirectorySnapshot>;

  /** 通讯录查询只使用机器人身份的请求能力。 */
  constructor(private readonly gateway: Pick<FeishuGateway, "requestBot">) {}

  /** 优先复用授权范围内的通讯录快照，注明截断和缺失情况。 */
  async search(query: string, limit = 10): Promise<FeishuUserSearch> {
    const keyword = normalized(query);
    if (!keyword) throw new Error("查询姓名不能为空");
    if (!this.cached || this.cached.expiresAt <= Date.now()) {
      if (!this.loading) {
        this.loading = this.load().then((snapshot) => {
          // 不完整结果短暂缓存，避免权限故障时每条消息都重新扫描整个组织。
          this.cached = { snapshot, expiresAt: Date.now() + (snapshot.warnings.length ? 30_000 : 300_000) };
          return snapshot;
        }).finally(() => { this.loading = undefined; });
      }
      await this.loading;
    }
    const snapshot = this.cached!.snapshot;
    const matched = [...snapshot.users.values()].filter((item) => [...item.names].some((name) => name.includes(keyword)));
    return {
      users: matched.slice(0, limit).map((item) => item.user),
      totalMatches: matched.length,
      scannedUsers: snapshot.users.size,
      complete: snapshot.warnings.length === 0,
      truncated: matched.length > limit,
      warnings: snapshot.warnings,
    };
  }

  /** 所有分页串行读取；重复或缺失的游标视为不完整响应，防止无限循环。 */
  private async pages<T extends { has_more?: boolean; page_token?: string }>(
    url: string,
    params: Record<string, unknown>,
    consume: (page: T) => void,
  ) {
    let pageToken: string | undefined;
    const tokens = new Set<string>();
    do {
      const page = await this.gateway.requestBot<T>("GET", url, { ...params, page_size: 50, page_token: pageToken });
      consume(page);
      if (!page.has_more) return;
      if (!page.page_token || tokens.has(page.page_token)) throw new Error("通讯录分页游标缺失或重复，查询未完成");
      pageToken = page.page_token;
      tokens.add(pageToken);
    } while (true);
  }

  /** 遍历授权部门及独立用户，保留部分查询失败的提示。 */
  private async load(): Promise<DirectorySnapshot> {
    const snapshot: DirectorySnapshot = { users: new Map(), warnings: [] };
    const departments = new Set<string>();
    const directUsers = new Set<string>();
    const params = { user_id_type: "open_id", department_id_type: "open_department_id" };
    /** 按 Open ID 合并多个部门返回的同一用户。 */
    const addUser = (item: DirectoryUser) => {
      if (!item.open_id) throw new Error("通讯录返回用户缺少 open_id");
      const existing = snapshot.users.get(item.open_id) ?? {
        user: { openId: item.open_id, name: item.name ?? item.en_name ?? "（姓名不可见）" },
        names: new Set<string>(),
      };
      for (const name of [item.name, item.en_name, item.nickname, item.email, item.enterprise_email]) {
        if (name) existing.names.add(normalized(name));
      }
      if (!existing.names.size) throw new Error("通讯录返回用户但姓名和邮箱均不可见");
      snapshot.users.set(item.open_id, existing);
      directUsers.delete(item.open_id);
    };
    /** 保留局部读取失败的警告，继续收集其他可见范围。 */
    const attempt = async (label: string, action: () => Promise<void>) => {
      try { await action(); } catch (error) {
        snapshot.warnings.push(`${label}：${error instanceof Error ? error.message : "读取失败"}`);
      }
    };

    await attempt("读取授权范围", () => this.pages<{
      department_ids?: string[]; user_ids?: string[]; group_ids?: string[]; has_more?: boolean; page_token?: string;
    }>("/open-apis/contact/v3/scopes", params, (page) => {
      page.department_ids?.forEach((id) => departments.add(id));
      page.user_ids?.forEach((id) => directUsers.add(id));
      if (page.group_ids?.length && !snapshot.warnings.includes("授权范围含用户组，用户组专属成员尚未展开")) {
        snapshot.warnings.push("授权范围含用户组，用户组专属成员尚未展开");
      }
    }));
    await attempt("读取独立授权用户", () => this.pages<Page<DirectoryUser>>("/open-apis/contact/v3/users", params, (page) => page.items?.forEach(addUser)));

    // 不同部门限量并行，单个部门仍串行翻页；集合防止重复授权和部门环路。
    const queue = [...departments];
    for (let index = 0; index < queue.length;) {
      const batch = queue.slice(index, index + 4);
      index += batch.length;
      await Promise.all(batch.map(async (department) => {
        await attempt(`读取部门 ${department} 的成员`, () => this.pages<Page<DirectoryUser>>(
          "/open-apis/contact/v3/users/find_by_department", { ...params, department_id: department },
          (page) => page.items?.forEach(addUser),
        ));
        await attempt(`读取部门 ${department} 的子部门`, () => this.pages<Page<{ open_department_id?: string }>>(
          `/open-apis/contact/v3/departments/${segment(department)}/children`, { ...params, fetch_child: false },
          (page) => page.items?.forEach((item) => {
            if (!item.open_department_id) throw new Error("子部门缺少 open_department_id");
            if (!departments.has(item.open_department_id)) {
              departments.add(item.open_department_id);
              queue.push(item.open_department_id);
            }
          }),
        ));
      }));
    }
    // 独立用户列表未覆盖的授权 ID 单独补读，避免不同授权配置遗漏成员。
    const missing = [...directUsers];
    for (let index = 0; index < missing.length; index += 50) {
      const ids = missing.slice(index, index + 50);
      await attempt("补读独立授权用户", async () => {
        const query = ids.map((id) => `user_ids=${encodeURIComponent(segment(id))}`).join("&");
        const result = await this.gateway.requestBot<Page<DirectoryUser>>("GET", `/open-apis/contact/v3/users/batch?${query}`, params);
        result.items?.forEach(addUser);
        if (ids.some((id) => directUsers.has(id))) throw new Error("部分授权用户未返回基础资料");
      });
    }
    return snapshot;
  }
}

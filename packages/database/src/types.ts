/** 两个驱动只共享仓储实际用到的 SQL 能力。事务中的语句必须经同一会话执行。 */
export interface Queryable {
  query<T extends object = Record<string, unknown>>(sql: string, params?: unknown[]):
    Promise<{ rows: T[]; rowCount: number | null }>;
}

export interface Transaction extends Queryable {
  exec(script: string): Promise<void>;
}

export interface Database extends Queryable {
  transaction<T>(run: (tx: Transaction) => Promise<T>): Promise<T>;
  end(): Promise<void>;
}

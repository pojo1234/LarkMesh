import { join } from "node:path";

export type PostgresConfig = { databaseDriver: "postgres"; databaseUrl: string; databaseSslMode: "require" | "disable" };
export type StorageConfig = (PostgresConfig | { databaseDriver: "pglite" }) & { dataDir: string };
export const databaseDirectory = (root: string) => join(root, "database");

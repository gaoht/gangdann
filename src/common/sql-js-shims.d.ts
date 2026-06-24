declare module 'sql.js' {
  export type SqlValue = number | string | Uint8Array | null;
  export type ParamsObject = Record<string, SqlValue>;
  export type ParamsCallback = (obj: ParamsObject) => void;
  export type BindParams = SqlValue[] | ParamsObject | null;

  export interface QueryExecResult {
    columns: string[];
    values: SqlValue[][];
  }

  export interface Statement {
    bind(params?: BindParams): boolean;
    step(): boolean;
    getAsObject(params?: ParamsObject): Record<string, SqlValue>;
    free(): boolean;
  }

  export interface Database {
    run(sql: string, params?: BindParams): void;
    exec(sql: string): QueryExecResult[];
    prepare(sql: string): Statement;
    close(): void;
  }

  export default function initSqlJs(config?: object): Promise<SqlJsStatic>;

  export interface SqlJsStatic {
    Database: new (data?: ArrayLike<number> | Uint8Array | string | null) => Database;
  }
}

declare module 'fts5sqljs' {
  import type { SqlJsStatic } from 'sql.js';
  const initSqlJs: () => Promise<SqlJsStatic>;
  export default initSqlJs;
}

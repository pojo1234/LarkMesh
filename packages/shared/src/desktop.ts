/** 可跨进程传输的值。令牌只在主进程和后台进程之间传递。 */
export type WorkerCommand = { type: "start"; dataDir: string; token: string } | { type: "stop" };
export type WorkerEvent =
  | { type: "ready"; port: number; workspace: string }
  | { type: "failed"; message: string }
  | { type: "notice"; id:string; title:string }
  | { type: "access" };

export interface DesktopBridge {
  onNoticeClick(listener:(id:string)=>void):void;
  selectDirectory(): Promise<string | null>;
  openWorkspace(): Promise<void>;
  restart(): Promise<void>;
}

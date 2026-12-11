/** 企业微信智能机器人配置。 */
/** 企业微信连接所需的最小配置；可见范围由企业微信应用自身控制。 */
export interface WecomConfig {
  enabled: boolean;
  botId?: string;
  secret?: string;
}
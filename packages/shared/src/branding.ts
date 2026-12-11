/**
 * 品牌常量 —— 显示名与内部标识解耦。
 *
 * 显示名(窗口标题、开始菜单、卸载项、界面)用「月牙桥边 Agent」;
 * 内部标识(数据目录 HermesCore、npm 包名 @hermes/*、协议字段)保持不变,
 * 避免用户升级后丢失历史数据。对应设计规格 v0.2 §2.2 决策 5。
 */
export const APP_NAME = '月牙桥边 Agent';
export const APP_NAME_EN = 'Yueya Qiaobian Agent';
export const APP_VERSION = '0.1.2';
export const APP_VENDOR = '月牙桥边';

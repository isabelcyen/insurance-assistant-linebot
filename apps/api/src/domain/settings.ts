export interface AgentSettings {
  digestTime: string; // HH:MM，預設 08:00（目前排程固定 08:00，保留欄位供日後調整）
  skipWeekends: boolean; // 預設 false：每天都推
  staleDays: number; // 停滯案件天數，預設 2
  appointmentLeadMinutes: number; // 約訪前提醒，0＝關閉
  privacyMode: boolean; // 推播姓名遮蔽、不顯示金額
  birthdayOffsets: number[]; // 生日提前天數
  premiumDueOffsets: number[]; // 續期保費：保單週年日（繳費日）前 N 天
  premiumEndOffsets: number[]; // 繳費期滿前 N 天
}

export const DEFAULT_SETTINGS: AgentSettings = {
  digestTime: '08:00',
  skipWeekends: false,
  staleDays: 2,
  appointmentLeadMinutes: 60,
  privacyMode: false,
  birthdayOffsets: [3, 0],
  premiumDueOffsets: [30, 14, 7],
  premiumEndOffsets: [30],
};

export function readSettings(json: string | null | undefined): AgentSettings {
  let s: Partial<AgentSettings> = {};
  try {
    s = json ? JSON.parse(json) : {};
  } catch {
    s = {};
  }
  return { ...DEFAULT_SETTINGS, ...s };
}

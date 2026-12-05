export interface LobPanelOptions {
  showMicroPrice: boolean;
  showTradeTape: boolean;
  spoofAlertThreshold: number;
  maxLevels: number;
}

export const DEFAULT_LOB_OPTIONS: LobPanelOptions = {
  showMicroPrice: true,
  showTradeTape: true,
  spoofAlertThreshold: 0.64,
  maxLevels: 20,
};


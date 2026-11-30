/** Server-owned transport identity. Never accept it as a method payload. */
export interface RuntimeCaller {
  webContentsId: number;
  connectionId: string;
  clientId: string;
  trustedLocal: boolean;
}
export const localIpcCaller: RuntimeCaller = {
  webContentsId: -1, connectionId: 'local-ipc', clientId: 'local-ipc', trustedLocal: true,
};

declare module 'ws' {
  namespace WebSocket {
    type RawData = Buffer | ArrayBuffer | Buffer[]
  }
  export default WebSocket
}

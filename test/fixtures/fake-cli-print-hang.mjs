/** 假 CLI：永不退出，用来验超时。 */
process.stdin.resume()
setInterval(() => {}, 1000)

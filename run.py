"""启动电子错题本：python run.py"""
import os
import socket

import uvicorn


def lan_ip() -> str:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("8.8.8.8", 80))
        return sock.getsockname()[0]
    except OSError:
        try:
            return socket.gethostbyname(socket.gethostname())
        except OSError:
            return "127.0.0.1"
    finally:
        sock.close()


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8000"))
    ip = lan_ip()
    print("=" * 52)
    print("  电子错题本已启动")
    print(f"  电脑访问: http://127.0.0.1:{port}")
    print(f"  手机访问: http://{ip}:{port}   (同一 WiFi)")
    print("  按 Ctrl+C 停止")
    print("=" * 52)
    uvicorn.run("app:app", host="0.0.0.0", port=port, reload=False)

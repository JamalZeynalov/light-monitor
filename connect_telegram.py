"""Одноразово підключає команду /status до вашого Worker."""
import hashlib
import hmac
import json
from email import policy
from email.parser import BytesParser
from urllib.request import Request, urlopen

from setup_helper import TLS_CONTEXT, api, setting, worker_url


def connect(owner):
    if not owner.isascii() or not owner.isdecimal() or int(owner) <= 0:
        raise ValueError("Потрібен додатний числовий ID вашого особистого чату.")
    token = setting("TELEGRAM_BOT_TOKEN")
    target = worker_url() + "/telegram"
    bot = "https://api.telegram.org/bot" + token
    current = api(bot + "/getWebhookInfo")["result"]["url"]
    if current and current != target:
        raise ValueError("Бот уже підключений до іншого webhook.")

    owner_id = int(owner)
    username = api(bot + "/getMe")["result"]["username"].lower()
    signed = f"light-monitor/status/v2:{owner_id}:{username}"
    signature = hmac.new(token.encode(), signed.encode(), hashlib.sha256).hexdigest()
    webhook_secret = f"v2_{owner_id}_{username}_{signature}"

    # Без участі Telegram перевіряємо, що Worker приймає команду власника.
    message = {"chat": {"id": owner_id, "type": "private"}, "from": {"id": owner_id},
               "text": "/status"}
    probe = Request(target, data=json.dumps({"message": message}).encode(), headers={
        "Content-Type": "application/json", "User-Agent": "LightMonitorSetup/1.0",
        "X-Telegram-Bot-Api-Secret-Token": webhook_secret})
    with urlopen(probe, context=TLS_CONTEXT, timeout=20) as response:
        body = response.read()
        content_type = response.headers.get("Content-Type", "")
        if content_type.startswith("multipart/form-data"):
            multipart = BytesParser(policy=policy.default).parsebytes(
                ("Content-Type: " + content_type + "\r\n\r\n").encode() + body)
            reply = {part.get_param("name", header="content-disposition"):
                     part.get_payload(decode=True).decode()
                     for part in multipart.iter_parts() if not part.get_filename()}
        else:
            reply = json.loads(body)
    if reply.get("method") not in ("sendMessage", "sendAnimation") or str(reply.get("chat_id")) != str(owner_id):
        raise ValueError("Worker не підтвердив обробку /status для цього ID.")

    payload = {"url": target, "allowed_updates": ["message"], "secret_token": webhook_secret}
    req = Request(bot + "/setWebhook", data=json.dumps(payload).encode(),
                  headers={"Content-Type": "application/json"})
    with urlopen(req, context=TLS_CONTEXT, timeout=20) as response:
        ok = json.load(response).get("ok")
    if not ok or api(bot + "/getWebhookInfo")["result"]["url"] != target:
        raise ValueError("Telegram не підтвердив адресу webhook.")
    print("Webhook підключено. Надішліть /status боту в особистому чаті.")


if __name__ == "__main__":
    try:
        connect(input("Ваш особистий числовий Telegram ID: ").strip())
    except (ValueError, OSError) as error:
        print("Не вдалося підключити webhook:", error)
        raise SystemExit(1)

"""CSTT Server Manager 1.2 — local development server; Python 3.10+."""
import json
import os
import queue
import re
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
import tkinter as tk
from tkinter import ttk, filedialog, messagebox

API = "https://mvp-cs2-api.mvpcsgo2.workers.dev/api/server-agent/poll"
MAPS = {"de_mirage","de_dust2","de_ancient","de_anubis","de_nuke","de_inferno","de_train","de_overpass","de_vertigo","de_cache"}
TOKEN_RE = re.compile(r"cstt_[a-f0-9]{64}\Z")
ID_RE = re.compile(r"[0-9]{1,18}\Z")
ROOT = Path(__file__).resolve().parent
BRIDGE = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "CSTT" / "active_match.json"

def bot_settings(match):
    counts=match.get("bot_counts",[0,0])
    difficulty=match.get("bot_difficulty",1)
    if not isinstance(counts,list) or len(counts)!=2 or any(type(n) is not int or not 0<=n<=5 for n in counts) or type(difficulty) is not int or not 0<=difficulty<=3:
        raise ValueError("Некорректный состав ботов")
    return counts,difficulty

def bot_commands(match):
    counts,difficulty=bot_settings(match)
    # Strictly generated from allowlisted counts; the API cannot supply console strings.
    commands=["mp_autoteambalance 0","mp_limitteams 0","bot_quota_mode normal","bot_quota 0","bot_kick",f"bot_difficulty {difficulty}"]
    commands+=["bot_add_t"]*counts[0]+["bot_add_ct"]*counts[1]
    return ("\n".join(commands)+"\n").encode("ascii")

def publish_match(match, port):
    if not match.get("veto_configured"): return
    series=match.get("series") or [match.get("map")]
    if not isinstance(series,list) or any(m not in MAPS for m in series) or len(set(series))!=len(series):
        raise ValueError("Некорректная серия карт")
    info={"id":str(match["id"]),"series":series,"best_of":int(match.get("best_of") or 1),
          "team_name":str(match.get("team_name","")),"opponent_name":str(match.get("opponent_name","")),
          "organizer_name":str(match.get("organizer_name") or ""),"port":port,"updated_at":time.time(),"bot_counts":bot_settings(match)[0],"bot_difficulty":bot_settings(match)[1],"practice":bool(match.get("practice"))}
    BRIDGE.parent.mkdir(parents=True,exist_ok=True)
    tmp=BRIDGE.with_suffix(".tmp"); tmp.write_text(json.dumps(info,ensure_ascii=False),encoding="utf-8"); tmp.replace(BRIDGE)

def clear_match():
    try: BRIDGE.unlink(missing_ok=True)
    except OSError: pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

def request_poll(token, payload):
    req = urllib.request.Request(API, json.dumps(payload).encode(),
        {"Authorization":"Bearer "+token, "Content-Type":"application/json", "Accept":"application/json"}, method="POST")
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=8) as response:
            result = json.loads(response.read(131072))
    except urllib.error.HTTPError as e:
        if e.code in (401, 403, 409):
            raise PermissionError("Ключ отключён, неверен или другой менеджер онлайн.") from None
        raise RuntimeError(f"API HTTP {e.code}") from None
    if not result.get("ok"):
        raise RuntimeError("API не принял запрос")
    return result["data"]

def launch_args(exe, map_name, port):
    # No command strings or arbitrary arguments are accepted from the website.
    if map_name not in MAPS or type(port) is not int or not 1024 <= port <= 65535:
        raise ValueError("Недопустимая карта или порт")
    return [str(exe), "-dedicated", "-console", "-ip", "127.0.0.1",
            "-port", str(port), "+sv_lan", "1", "+game_type", "0",
            "+game_mode", "1", "+map", map_name]

def server_responds(port):
    """Ask the local server using A2S_INFO. No remote hosts are contacted."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.settimeout(1.0)
            sock.connect(("127.0.0.1", port))
            packet=b"\xff\xff\xff\xffTSource Engine Query\x00"
            sock.send(packet)
            data=sock.recv(2048)
            if data[:5]==b"\xff\xff\xff\xffA" and len(data)>=9:
                sock.send(packet+data[5:9]); data=sock.recv(2048)
            return data[:5]==b"\xff\xff\xff\xffI"
    except OSError:
        return False

class Agent:
    def __init__(self, exe, token, port, emit):
        self.exe,self.token,self.port,self.emit=exe,token,port,emit
        self.device=uuid.uuid4().hex
        self.stop_event=threading.Event()
        self.process=None; self.log_file=None; self.match=""; self.state="idle"
        self.finish_at=None; self.context=None; self.error=""; self.last_launch=0; self.bots_applied=False; self.bots_after=0
        self.thread=threading.Thread(target=self.loop,daemon=False)
        self.commands=queue.Queue()

    def start(self):
        self.thread.start()

    def status(self, text):
        self.emit(text)

    def start_match(self, match):
        mid=str(match.get("id","")); map_name=match.get("map")
        if not ID_RE.fullmatch(mid) or map_name not in MAPS:
            raise ValueError("Некорректный матч из API")
        bot_settings(match)
        self.match=mid
        self.context=match
        self.bots_applied=False; self.bots_after=time.monotonic()+3
        publish_match(match,self.port)
        log_dir=ROOT/"logs"; log_dir.mkdir(exist_ok=True)
        self.log_file=(log_dir/f"match-{mid}.log").open("ab",buffering=0)
        self.state="starting"
        self.last_launch=time.monotonic()
        try:
            self.process=subprocess.Popen(launch_args(self.exe,map_name,self.port),
                  cwd=str(self.exe.parent),stdin=subprocess.PIPE,
                  stdout=self.log_file,stderr=subprocess.STDOUT,
                  creationflags=getattr(subprocess,"CREATE_NEW_PROCESS_GROUP",0))
        except Exception:
            self.log_file.close(); self.log_file=None; self.context=None; clear_match(); raise
        self.status(f"Матч #{mid}: {match.get('team_name','')} vs {match.get('opponent_name','')} | {map_name}")

    def shutdown_process(self):
        p=self.process
        if p is not None and p.poll() is None:
            self.state="stopping"
            self.status("Останавливаю локальный сервер…")
            try:
                if p.stdin: p.stdin.write(b"quit\n"); p.stdin.flush()
                p.wait(timeout=12)
            except (OSError,ValueError,subprocess.TimeoutExpired):
                try:
                    p.terminate(); p.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    p.kill(); p.wait(timeout=5)
        if p is not None and p.stdin: p.stdin.close()
        if self.log_file: self.log_file.close()
        self.process=None; self.log_file=None; self.context=None; clear_match()

    def loop(self):
        retry=10
        try:
            while not self.stop_event.is_set():
                if self.process is not None:
                    if self.context:
                        try:
                            requested=self.commands.get_nowait()
                            series=self.context.get("series") or [self.context.get("map")]
                            if requested in series and self.process.poll() is None and self.process.stdin:
                                self.process.stdin.write(("changelevel "+requested+"\n").encode("ascii")); self.process.stdin.flush()
                                self.bots_applied=False; self.bots_after=time.monotonic()+5
                                self.status("Карта: "+requested)
                        except (queue.Empty,OSError,ValueError): pass
                        try: publish_match(self.context,self.port)
                        except (OSError,ValueError): pass
                    if self.process.poll() is not None:
                        self.shutdown_process()
                        self.state="error"; self.error="Игровой сервер завершился. Проверь logs; отключи и заново включи менеджер."
                    elif self.state not in ("stopping","error"):
                        self.state="ready" if server_responds(self.port) else "running"
                        if self.state=="ready" and self.context and not self.bots_applied and time.monotonic()>=self.bots_after:
                            try:
                                self.process.stdin.write(bot_commands(self.context)); self.process.stdin.flush()
                                self.bots_applied=True
                            except (OSError,ValueError,AttributeError) as e:
                                self.state="error"; self.error="Не удалось передать настройки ботов: "+str(e)
                try:
                    payload={"device_id":self.device,"match_id":self.match or None,
                             "state":self.state,"bot_support":True,"message":self.error or ("Локальный тест • 127.0.0.1" if self.process else "")}
                    data=request_poll(self.token,payload)
                    retry=10
                    if self.process is not None:
                        if data.get("active",{}).get("match_status")=="completed" if data.get("active") else False:
                            if self.finish_at is None:
                                self.finish_at=time.monotonic()+300
                                self.status("Результат сохранён на сайте. Остановка через 5 минут.")
                        if self.finish_at is not None and time.monotonic()>=self.finish_at:
                            self.shutdown_process(); self.match=""; self.finish_at=None; self.state="idle"
                    elif self.state=="idle" and data.get("next"):
                        try:
                            self.start_match(data["next"])
                        except (OSError,ValueError) as e:
                            self.state="error"; self.error=f"Не удалось запустить сервер: {e}"
                            self.status(self.error)
                    elif self.state=="idle":
                        self.status("Онлайн • ожидание назначенного матча")
                    if self.state=="ready": self.status(f"Матч #{self.match} • локальный сервер отвечает")
                    if self.state=="error": self.status(self.error)
                except PermissionError as e:
                    # Do not stop a running game just because credentials or Internet fail.
                    self.status(str(e)+" Если матч идёт — останови вручную после окончания.")
                    retry=30
                except (OSError,ValueError,RuntimeError) as e:
                    self.status(f"Нет связи с CSTT: {e}. Повтор через {retry} сек.")
                    retry=min(retry*2,60)
                # The confirmed five-minute countdown is independent of later network outages.
                if self.process is not None and self.finish_at is not None and time.monotonic()>=self.finish_at:
                    self.shutdown_process(); self.match=""; self.finish_at=None; self.state="idle"
                self.stop_event.wait(retry)
        finally:
            self.shutdown_process()
            try:
                request_poll(self.token,{"device_id":self.device,"bot_support":True,"state":"paused","match_id":None,"message":"Менеджер приостановлен"})
            except Exception:
                pass
            self.status("Менеджер остановлен")

class App:
    def __init__(self, root):
        self.root=root; root.title("CSTT Server Manager 1.2"); root.geometry("680x480"); root.minsize(600,440)
        self.agent=None; self.events=queue.Queue(); self.closing=False
        frame=ttk.Frame(root,padding=20); frame.pack(fill="both",expand=True)
        ttk.Label(frame,text="CSTT SERVER MANAGER",font=("Segoe UI",19,"bold")).pack(anchor="w")
        ttk.Label(frame,text="Локальный выделенный сервер CS2 · один матч за раз").pack(anchor="w",pady=(0,14))
        ttk.Label(frame,text="Путь к cs2.exe").pack(anchor="w")
        line=ttk.Frame(frame);line.pack(fill="x")
        default=Path(r"C:\Program Files (x86)\Steam\steamapps\common\Counter-Strike Global Offensive\game\bin\win64\cs2.exe")
        self.exe=tk.StringVar(value=str(default) if default.exists() else "")
        ttk.Entry(line,textvariable=self.exe).pack(side="left",fill="x",expand=True)
        ttk.Button(line,text="Обзор",command=self.browse).pack(side="left",padx=(8,0))
        ttk.Label(frame,text="Ключ из CSTT → Matches → Server Manager").pack(anchor="w",pady=(10,0))
        self.token=tk.StringVar();ttk.Entry(frame,textvariable=self.token,show="•").pack(fill="x")
        ttk.Label(frame,text="Локальный порт (по умолчанию 27015)").pack(anchor="w",pady=(10,0))
        self.port=tk.StringVar(value="27015");ttk.Entry(frame,textvariable=self.port,width=10).pack(anchor="w")
        buttons=ttk.Frame(frame);buttons.pack(fill="x",pady=14)
        self.start_button=ttk.Button(buttons,text="Подключить и ждать матч",command=self.start);self.start_button.pack(side="left")
        self.stop_button=ttk.Button(buttons,text="Остановить",command=self.stop,state="disabled");self.stop_button.pack(side="left",padx=8)
        self.map_choice=tk.StringVar()
        row=ttk.Frame(frame); row.pack(fill="x",pady=(0,8))
        ttk.Label(row,text="Следующая карта серии:").pack(side="left")
        self.map_select=ttk.Combobox(row,textvariable=self.map_choice,state="readonly",width=18);self.map_select.pack(side="left",padx=8)
        ttk.Button(row,text="Сменить карту",command=self.change_map).pack(side="left")
        self.status=tk.StringVar(value="Офлайн")
        ttk.Label(frame,textvariable=self.status,wraplength=550,foreground="#174c94",font=("Segoe UI",11,"bold")).pack(anchor="w")
        ttk.Label(frame,text="Поддержка ботов 0–5 на сторону. MyHUD читает активный матч и список карт.",wraplength=550).pack(anchor="w",pady=(8,0))
        ttk.Label(frame,text="Только localhost; не публикует домашний IP. Ключ хранится только в памяти.",wraplength=550).pack(anchor="w",pady=(12,0))
        root.protocol("WM_DELETE_WINDOW",self.close)
        root.after(250,self.drain)

    def browse(self):
        path=filedialog.askopenfilename(title="Выбери cs2.exe",filetypes=[("CS2 executable","cs2.exe")])
        if path:self.exe.set(path)

    def start(self):
        try:
            exe=Path(self.exe.get()).expanduser().resolve()
            if exe.name.lower()!="cs2.exe" or not exe.is_file():
                raise ValueError("Укажи существующий cs2.exe из game/bin/win64")
            token=self.token.get().strip()
            if not TOKEN_RE.fullmatch(token):raise ValueError("Вставь ключ подключения CSTT")
            port=int(self.port.get());launch_args(exe,"de_mirage",port)
            if server_responds(port):raise ValueError("На данном порту уже отвечает сервер. Выбери другой порт.")
        except (ValueError,OSError) as e:
            messagebox.showerror("Настройки",str(e));return
        self.agent=Agent(exe,token,port,self.events.put)
        self.start_button.configure(state="disabled");self.stop_button.configure(state="normal");self.status.set("Подключаюсь…")
        self.agent.start()

    def change_map(self):
        if self.agent and self.agent.context and self.map_choice.get() in (self.agent.context.get("series") or []):
            if messagebox.askyesno("Смена карты","Текущая карта будет завершена. Продолжить только после сохранения результата?"):
                self.agent.commands.put(self.map_choice.get())

    def stop(self):
        if self.agent and self.agent.thread.is_alive():
            if self.agent.process and not messagebox.askyesno("Остановка","Активный матч будет прерван. Остановить?"):return
            self.agent.stop_event.set();self.stop_button.configure(state="disabled")

    def close(self):
        if self.agent and self.agent.thread.is_alive():
            if self.agent.process and not messagebox.askyesno("Выход","Активный матч будет остановлен. Выйти?"):return
            self.closing=True;self.agent.stop_event.set();self.stop_button.configure(state="disabled")
        else:self.root.destroy()

    def drain(self):
        series=(self.agent.context.get("series") or []) if self.agent and self.agent.context else []
        if tuple(self.map_select["values"])!=tuple(series):
            self.map_select["values"]=series
            self.map_choice.set(series[0] if series else "")
        while True:
            try:self.status.set(self.events.get_nowait())
            except queue.Empty:break
        if self.agent and not self.agent.thread.is_alive():
            self.agent=None
            self.start_button.configure(state="normal");self.stop_button.configure(state="disabled")
            if self.closing:self.root.destroy();return
        self.root.after(250,self.drain)

if __name__=="__main__":
    root=tk.Tk();App(root);root.mainloop()

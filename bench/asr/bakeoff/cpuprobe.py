import os, sys, time, multiprocessing as mp
def burn(sec, q):
    t0 = time.time(); c0 = time.process_time(); x = 0
    while time.time() - t0 < sec: x += 1
    q.put(time.process_time() - c0)
for n in [int(a) for a in sys.argv[1:]]:
    q = mp.Queue(); ps = [mp.Process(target=burn, args=(12, q)) for _ in range(n)]
    [p.start() for p in ps]; [p.join() for p in ps]
    cpu = sum(q.get() for _ in range(n))
    print(f"{time.strftime('%H:%M:%S')} {n} busy processes for 12 s: {cpu:.1f} CPU-s = {cpu/12:.2f} CPUs", flush=True)

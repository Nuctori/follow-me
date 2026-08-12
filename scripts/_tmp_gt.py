import json
import re

with open("outputs/predict-input.jsonl", encoding="utf-8") as f:
    text = f.read()
lines = text.splitlines()
data = [json.loads(line) for line in lines]


def find_next_user_reaction(prod_text, data, cur_idx):
    prefix = prod_text[:40].strip()
    cands = []
    for j, d in enumerate(data):
        if j == cur_idx:
            continue
        for field in ("sessionContext", "relatedHistory"):
            t = d.get(field, "")
            for m in re.finditer(
                r"\[产出\](.*?)(?:\[用户回应\](.*?))(?=\[历史轮次|\Z)", t, re.S
            ):
                prod_txt = m.group(1).strip()
                reply = m.group(2).strip()
                if prod_txt[:40] == prefix:
                    cands.append((j, field, prod_txt[:60], reply[:150]))
    return cands


for i in range(50, 99):
    d = data[i]
    cands = find_next_user_reaction(d["producer"], data, i)
    if cands:
        c = cands[0]
        print("[{0}] {1} -> NEXT-USER: {2}".format(i + 1, d["id"][:8], c[3]))
    else:
        print("[{0}] {1} -> no match found".format(i + 1, d["id"][:8]))

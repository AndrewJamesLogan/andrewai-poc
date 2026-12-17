import json, re, sys, os, hashlib
RAW = sys.argv[1]; OUT = sys.argv[2]
TARGET, MAXW, OVERLAP = 260, 340, 40
TS = re.compile(r'^(\d\d):(\d\d):(\d\d)[,.]\d+ --> ')
def title_of(fn):
    t = fn[:-4]
    t = re.sub(r'\.vtt$', '', t)
    t = re.sub(r' - PDF Version PDF$| - PDF$', '', t)
    t = t.replace('Trianing', 'Training')
    return t.strip()
def kind_of(fn, text):
    if fn.endswith('.docx.txt') or 'Philosophy Suite' in fn: return 'document'
    if TS.search(text) or re.search(r'^\d\d:\d\d:\d\d[,.]\d+ --> ', text, re.M): return 'transcript'
    if fn.endswith('.vtt.txt') or 'ChatGPT Training' in fn: return 'transcript'
    return 'pdf'
def norm(s):
    s = s.replace('\u00ad','').replace('\ufb01','fi').replace('\ufb02','fl').replace('\u2019',"'").replace('\u2018',"'").replace('\u201c','"').replace('\u201d','"')
    s = re.sub(r'(\w)-\n(\w)', r'\1\2', s)
    s = re.sub(r'[ \t]+', ' ', s)
    return s
def units_srt(text):
    # returns list of (label, text) sentences-ish with timestamps
    out=[]; cur_ts=None
    lines=text.split('\n'); i=0
    for ln in lines:
        ln=ln.strip().replace('\f','')
        if not ln or re.fullmatch(r'\d+', ln): continue
        m=TS.match(ln)
        if m:
            h,mi,se=map(int,m.groups()); cur_ts=f"{h}:{mi:02d}:{se:02d}" if h else f"{mi}:{se:02d}"; continue
        out.append((cur_ts, ln))
    return out
def units_pages(text, title=''):
    out=[]
    from collections import Counter
    pages=text.split('\f')
    cnt=Counter(l.strip() for pg in pages for l in set(pg.split('\n')) if l.strip())
    rep={l for l,c in cnt.items() if c>=max(5,len(pages)//4) and len(l.split())<=8}
    tl=title.lower()
    for pno, page in enumerate(pages, start=1):
        keep=[]
        for l in page.split('\n'):
            ls=l.strip(); core=re.sub(r'^\d+\s+|\s+\d+$','',ls).strip().lower()
            if ls in rep or re.fullmatch(r'\d{1,3}',ls) or (tl and core==tl): keep.append(''); continue
            keep.append(l)
        page = norm('\n'.join(keep))
        paras = re.split(r'\n\s*\n', page)
        for p in paras:
            p = ' '.join(x.strip() for x in p.split('\n') if x.strip())
            if not p or re.fullmatch(r'[\d\s]+', p): continue
            if re.fullmatch(r'.{0,60}\s\d{1,3}', p) and len(p.split())<10 and pno<=6: continue  # TOC lines
            out.append((pno, p))
    return out
def units_plain(text):
    text=norm(text)
    paras=re.split(r'\n\s*\n', text)
    out=[]
    for p in paras:
        p=' '.join(x.strip() for x in p.split('\n') if x.strip())
        if p: out.append((None,p))
    return out
def split_long(label, p):
    words=p.split()
    if len(words)<=MAXW: return [(label,p)]
    sents=re.split(r'(?<=[.!?])\s+', p); res=[]; buf=[]
    for s in sents:
        if buf and len(' '.join(buf+[s]).split())>TARGET: res.append((label,' '.join(buf))); buf=[]
        buf.append(s)
    if buf: res.append((label,' '.join(buf)))
    final=[]
    for l,t in res:
        w=t.split()
        for k in range(0,len(w),MAXW): final.append((l,' '.join(w[k:k+MAXW])))
    return final
def chunks_from(units):
    us=[]
    for l,t in units: us.extend(split_long(l,t))
    chunks=[]; buf=[]; n=0; fresh=0
    for l,t in us:
        w=len(t.split())
        if buf and fresh>=60 and n+w>TARGET:
            chunks.append(buf)
            # overlap: keep tail units up to OVERLAP words
            tail=[]; tw=0
            for u in reversed(buf):
                uw=len(u[1].split())
                if tw+uw>OVERLAP: break
                tail.insert(0,u); tw+=uw
            buf=tail; n=tw; fresh=0
        buf.append((l,t)); n+=w; fresh+=w
    if buf and (not chunks or n>OVERLAP+15): chunks.append(buf)
    elif buf: chunks[-1]=chunks[-1]+[u for u in buf if u not in chunks[-1]]
    return chunks
sources=[]; allch=[]
for fn in sorted(os.listdir(RAW)):
    text=open(os.path.join(RAW,fn),encoding='utf-8',errors='replace').read()
    k=kind_of(fn,text); title=title_of(fn)
    if re.search(r'^\d\d:\d\d:\d\d[,.]\d+ --> ', text, re.M):
        units=units_srt(text); lab='time'
        # join srt fragments into sentence-ish runs of ~40 words
        merged=[]; cur=None; buf=[]
        for ts,t in units:
            if not buf: cur=ts
            buf.append(t)
            if len(' '.join(buf).split())>=40 and re.search(r'[.!?]$', t): merged.append((cur,' '.join(buf))); buf=[]
        if buf: merged.append((cur,' '.join(buf)))
        units=merged
    elif '\f' in text: units=units_pages(text,title); lab='page'
    else: units=units_plain(text); lab=None
    cks=chunks_from(units)
    words=sum(len(t.split()) for _,t in units)
    src={'key':hashlib.sha1(fn.encode()).hexdigest()[:12],'title':title,'filename':fn.replace('.txt','') if not fn.endswith(('.vtt.txt','Questions.txt')) else fn,'kind':k,'words':words,'chunks':len(cks)}
    sources.append(src)
    for i,c in enumerate(cks):
        labels=[l for l,_ in c if l is not None]
        loc=None
        if labels:
            if lab=='page': loc = f"p. {labels[0]}" if labels[0]==labels[-1] else f"pp. {labels[0]}-{labels[-1]}"
            elif lab=='time': loc = f"at {labels[0]}"
        content=' '.join(t for _,t in c)
        allch.append({'source':src['key'],'i':i,'loc':loc,'page_start':labels[0] if lab=='page' and labels else None,'content':content})
json.dump({'sources':sources,'chunks':allch}, open(OUT,'w'), ensure_ascii=False)
for s in sources: print(s['chunks'], s['words'], s['kind'], s['title'])
print('total chunks', len(allch), 'words', sum(s['words'] for s in sources))

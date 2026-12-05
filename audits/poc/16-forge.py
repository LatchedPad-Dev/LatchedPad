# Probability that a fresh random LM-OTS (W=4, p=67) digest is forgeable from two signatures on the same leaf.
import os, math, hashlib, statistics
def digits(Q):
    d=[]
    for b in Q: d += [b>>4, b&15]
    S=sum(15-x for x in d)
    cks=(S<<4)&0xffff
    d += [(cks>>12)&15,(cks>>8)&15,(cks>>4)&15]
    return d
def prob(f):
    # dist over S = sum(15-c_i), c_i uniform in [0,15] restricted to c_i >= f_i (mass 1/16 each)
    dist={0:1.0}
    for i in range(64):
        nd={}
        for s,p in dist.items():
            for c in range(f[i],16):
                nd[s+15-c]=nd.get(s+15-c,0)+p/16
        dist=nd
    g=f[64:]
    tot=0.0
    for s,p in dist.items():
        if (s>>8)>=g[0] and ((s>>4)&15)>=g[1] and (s&15)>=g[2]: tot+=p
    return tot
res=[]
for t in range(400):
    a=digits(hashlib.sha256(os.urandom(32)).digest()); b=digits(hashlib.sha256(os.urandom(32)).digest())
    f=[min(x,y) for x,y in zip(a,b)]
    p=prob(f)
    res.append(math.log2(p) if p>0 else -999)
res.sort()
print("n",len(res),"zero-prob pairs",sum(1 for r in res if r<-900))
ok=[r for r in res if r>-900]
print("median log2 p", statistics.median(ok))
print("best 10% log2 p", ok[int(len(ok)*0.9)], "best", ok[-1], "worst", ok[0])
for th in (-35,-40,-45,-50,-55):
    print("fraction with log2 p >=",th, sum(1 for r in ok if r>=th)/len(ok))

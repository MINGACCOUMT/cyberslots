"""Run after building mobile/dist. Only use --init once on the signing machine."""
import base64, hashlib, json, sys, time, zipfile
from pathlib import Path
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

root = Path(__file__).resolve().parents[1]
key = Path.home() / '.codex' / 'cyberslots-ota.pem'
pub = root / 'android-client/res/raw/ota_public.der'
out = root / 'dist/ota'
web = root / 'mobile/dist'
if '--init' in sys.argv:
    if pub.exists() or key.exists():
        sys.exit('Refusing to replace existing signing identity')
    private = rsa.generate_private_key(public_exponent=65537, key_size=3072)
    pub.parent.mkdir(exist_ok=True)
    with key.open('xb') as f:
        f.write(private.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    pub.write_bytes(private.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo))
private = serialization.load_pem_private_key(key.read_bytes(), password=None)
out.mkdir(exist_ok=True, parents=True)
tmp = out / 'package.tmp'
with zipfile.ZipFile(tmp, 'w', zipfile.ZIP_DEFLATED) as z:
    for p in sorted(web.rglob('*')):
        if p.is_file() and p.suffix in {'.html','.js','.css','.png','.json','.woff','.woff2','.ttf','.svg','.webp','.wasm'}:
            p.resolve().relative_to(web.resolve())
            z.write(p, p.relative_to(web).as_posix())
    z.getinfo('index.html')
    z.getinfo('version.json')
size = tmp.stat().st_size
if size > 32*1024*1024:
    sys.exit('Bundle too large')
digest = hashlib.sha256(tmp.read_bytes()).hexdigest()
payload = json.dumps(dict(shell=3, build=time.time_ns()//1000000, size=size, sha256=digest)).encode()
sig = private.sign(payload, padding.PKCS1v15(), hashes.SHA256())
serialization.load_der_public_key(pub.read_bytes()).verify(sig, payload, padding.PKCS1v15(), hashes.SHA256())
tmp.replace(out / (digest+'.zip'))
(out/'current.json').write_text(json.dumps(dict(payload=base64.b64encode(payload).decode(),signature=base64.b64encode(sig).decode())))
print(payload.decode())

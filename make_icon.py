"""用用户提供的图片生成透明底人物图标 + Windows ICO。"""
from PIL import Image, ImageFilter
import numpy as np
from scipy import ndimage
import base64, io, os

SRC = r'D:\新建文件夹\xwechat_files\wxid_9bgz91drwdbm22_1abd\temp\RWTemp\2026-12\9e20f478899dc29eb19741386f9343c8\18b418d27a951a082d2a3d722056e9f8.jpg'
OUT_DIR = r'D:\桌面\WorkBuddy多账号工作台-桌面版\build'

im = Image.open(SRC).convert('RGBA')
a = np.array(im)
rgb = a[:, :, :3].astype(np.int16)
mn = rgb.min(axis=2); mx = rgb.max(axis=2)
# 棋盘格背景：高亮、近中性灰（B 比 R 略高）
bg_candidate = (mn >= 233) & ((mx - mn) <= 13)

lab, n = ndimage.label(bg_candidate)
border = set(np.unique(lab[0, :])) | set(np.unique(lab[-1, :])) | set(np.unique(lab[:, 0])) | set(np.unique(lab[:, -1]))
border.discard(0)
bg = np.isin(lab, list(border))
fg = ~bg

# 只保留最大前景连通块（人物 + 抱着的 WorkBuddy logo），去掉周围爱心/星星装饰
flab, fn = ndimage.label(fg)
if fn > 1:
    sizes = ndimage.sum(np.ones_like(flab), flab, range(1, fn + 1))
    keep = int(np.argmax(sizes)) + 1
    fg = flab == keep

alpha = (fg.astype(np.uint8) * 255)
# 轻微羽化，消除 JPG 棋盘格边缘残留
alpha_img = Image.fromarray(alpha, mode='L').filter(ImageFilter.GaussianBlur(0.65))
a[:, :, 3] = np.array(alpha_img)
out = Image.fromarray(a, mode='RGBA')
bbox = out.getbbox()
if bbox:
    out = out.crop(bbox)

png_path = os.path.join(OUT_DIR, 'avatar.png')
out.save(png_path)
print('PNG', png_path, out.size)

# 等比补齐到正方形透明画布（居中），避免 ICO 强行拉伸导致任务栏图标压扁变形
def square_pad(img):
    side = max(img.size)
    canvas = Image.new('RGBA', (side, side), (0, 0, 0, 0))
    canvas.paste(img, ((side - img.size[0]) // 2, (side - img.size[1]) // 2), img)
    return canvas

sq = square_pad(out)

# ICO：保持透明背景，方形等比缩放
ico_sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
ico_path = os.path.join(OUT_DIR, 'icon.ico')
sq.save(ico_path, format='ICO', sizes=ico_sizes)
print('ICO', ico_path, os.path.getsize(ico_path))

# UI 侧边栏 logo：96x96 透明 PNG 的 base64
thumb = out.copy()
thumb.thumbnail((96, 96), Image.LANCZOS)
buf = io.BytesIO(); thumb.save(buf, format='PNG', optimize=True)
b64 = base64.b64encode(buf.getvalue()).decode('ascii')
with open(os.path.join(OUT_DIR, 'avatar_b64.txt'), 'w', encoding='ascii') as f:
    f.write(b64)
print('B64 len', len(b64))

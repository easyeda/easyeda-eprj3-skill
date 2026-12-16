from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent
OUT = ROOT / 'PCB三者关系-1比1.png'
S = 2
im = Image.new('RGB', (1920*S, 1920*S), '#F4F7FC')
d = ImageDraw.Draw(im)
REG = r'C:\Windows\Fonts\msyh.ttc'
BOLD = r'C:\Windows\Fonts\msyhbd.ttc'

def font(n, bold=False):
    return ImageFont.truetype(BOLD if bold else REG, n*S)

def text(x, y, value, size=32, fill='#273449', bold=False, anchor='lt'):
    d.text((x*S, y*S), value, font=font(size, bold), fill=fill, anchor=anchor)

def rounded(box, fill, outline=None, radius=26, width=2):
    d.rounded_rectangle(tuple(v*S for v in box), radius=radius*S,
                        fill=fill, outline=outline, width=width*S)

def arrow(points, fill='#60718C', width=5):
    import math
    d.line([(x*S,y*S) for x,y in points], fill=fill, width=width*S, joint='curve')
    x,y=points[-1]; px,py=points[-2]; a=math.atan2(y-py,x-px)
    p=[(x,y),(x-17*math.cos(a-.48),y-17*math.sin(a-.48)),
       (x-17*math.cos(a+.48),y-17*math.sin(a+.48))]
    d.polygon([(u*S,v*S) for u,v in p],fill=fill)

text(80, 70, 'AI、工作流、嘉立创 EDA', 66, bold=True)
text(80, 160, 'AI 下任务  /  工作流算线路  /  EDA 写入工程并检查', 35, '#536580')
text(1840, 110, '当前正式入口', 28, '#536580', anchor='rt')

colors = {'AI':('#EAF0FF','#3E63DD'), 'WF':('#E5F4EF','#167A60'), 'EDA':('#FFF1DF','#B86714')}
cards = [
    (80,'AI','AI','理解需求与调用入口',[
        '读取 Skill 与工作流说明',
        '准备本项目任务与约束',
        '调用 plan / run / status',
        '读取证据，向你报告结果',
    ]),
    (700,'WF','工作流','规则 + 策略 + 实际算法',[
        '读取 EDA 的真实焊盘数据',
        '计算布局、芯片出口与路径',
        '处理优先顺序、换层与重布',
        '计算端点、铜层、线宽与孔位',
        '复核实际铜箔、网表与规则',
    ]),
    (1320,'EDA','嘉立创 EDA','通过 CLI / API 操作工程',[
        '导入器件，返回封装与焊盘',
        '按坐标放件、画线和打孔',
        '重建铺铜、写入泪滴、保存',
        '运行原生 DRC，供冷开读回',
    ]),
]
for x,key,title,sub,items in cards:
    bg,accent=colors[key]
    rounded((x,280,x+520,960),'#FFFFFF', '#DDE5F0')
    rounded((x+24,306,x+496,475),bg)
    text(x+48,330,title,48,accent,True)
    text(x+48,405,sub,27,accent)
    for i,item in enumerate(items):
        text(x+36,525+i*73,'• '+item,27)

arrow([(611,620),(687,620)],'#3E63DD')
text(650,570,'任务',24,'#3E63DD',anchor='mt')
arrow([(1231,620),(1307,620)],'#167A60')
text(1270,570,'几何',24,'#167A60',anchor='mt')
arrow([(1580,976),(1580,1030),(960,1030),(960,976)],'#B86714')
rounded((1010,1005,1530,1054),'#F4F7FC',radius=10)
text(1270,1010,'真实焊盘 / 实际铜箔 / DRC',26,'#9B5B16',anchor='mt')

text(80,1110,'执行顺序',43,bold=True)
def step(box, role, title, desc):
    x0,y0,x1,y1=box; bg,accent=colors[role]
    rounded(box,bg)
    text((x0+x1)/2,y0+24,title,34,accent,True,anchor='mt')
    text((x0+x1)/2,y0+82,desc,26,anchor='mt')

step((80,1200,600,1365),'AI','① AI 准备任务','工程、网络与本项目约束')
step((700,1200,1220,1365),'WF','② 工作流计算','校验、布局与具体线路')
step((1320,1200,1840,1365),'EDA','③ EDA 写入','按坐标放件、创建线段与过孔')
step((1320,1420,1840,1585),'EDA','④ EDA 原生检查','铺铜、泪滴、保存与 DRC')
step((700,1420,1220,1585),'WF','⑤ 工作流验收','关闭后冷开，读回实际结果')
step((80,1420,600,1585),'AI','⑥ AI 报告结果','读取状态、工程和证据')
arrow([(615,1282),(685,1282)])
arrow([(1235,1282),(1305,1282)])
arrow([(1580,1375),(1580,1410)])
arrow([(1305,1502),(1235,1502)])
arrow([(685,1502),(615,1502)])

rounded((80,1640,1840,1795),'#FFFFFF','#DDE5F0')
text(118,1665,'传给 EDA：网络名、线段坐标、铜层、线宽和过孔尺寸',32,bold=True)
text(118,1725,'网络优先级由工作流内部处理；默认不调用 EDA 的 autoRouting()。',29,'#536580')
text(80,1835,'注：Freerouting 属于另一条试验路径，尚未完整接入 DSH 正式入口。',26,'#66768F')
im.resize((1920,1920),Image.Resampling.LANCZOS).save(OUT,dpi=(160,160))
print(str(OUT))

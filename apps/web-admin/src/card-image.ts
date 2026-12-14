import QRCode from 'qrcode';
import { MEMBER_TYPE_AR, type MemberType } from '@tf/web-common';
import { api } from './lib';

export interface PrintCard { id: string; serial: number; code: string; name: string | null; member_type: MemberType | null }
export const serialText = (n: number) => String(n).padStart(5, '0');

/** Bank-card size (85.6 × 54 mm) at 300 dpi. */
const W = 1011, H = 638;

function image(src: string) {
  return new Promise<HTMLImageElement>((ok, fail) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => fail(new Error('تعذّر تحميل الشعار')); i.src = src; });
}

/** The same picture is printed on paper and downloaded as PNG for a print shop. */
async function drawCard(card: PrintCard): Promise<HTMLCanvasElement> {
  await Promise.all([document.fonts.load('800 50px Cairo', 'سائق'), document.fonts.load('600 30px Cairo', 'سائق')]);
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const g = canvas.getContext('2d')!;
  g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
  g.fillStyle = '#1f2a8c'; g.fillRect(0, 0, W, 26); g.fillRect(0, H - 26, W, 26);
  const qr = document.createElement('canvas');
  await QRCode.toCanvas(qr, card.code, { errorCorrectionLevel: 'Q', margin: 3, width: 500, color: { dark: '#000000', light: '#ffffff' } });
  g.drawImage(qr, 30, (H - 500) / 2, 500, 500);
  const logo = await image('/logo.webp');
  const cx = 765, k = Math.min(330 / logo.width, 190 / logo.height);
  g.drawImage(logo, cx - (logo.width * k) / 2, 60, logo.width * k, logo.height * k);
  g.direction = 'rtl'; g.textAlign = 'center';
  const line = (text: string, y: number, size: number, color: string, weight = 800) => {
    g.fillStyle = color;
    do { g.font = `${weight} ${size}px Cairo, sans-serif`; size -= 2; } while (g.measureText(text).width > 420 && size > 18);
    g.fillText(text, cx, y);
  };
  if (card.name) {
    line(card.name, 335, 50, '#141b5e');
    line(MEMBER_TYPE_AR[card.member_type ?? 'driver'], 390, 34, '#555b7a', 600);
  } else line('كارت النقاط والإكراميات', 350, 42, '#141b5e');
  line(`رقم ${serialText(card.serial)}`, 465, 44, '#c8102e');
  line('لا تصوّر الكارت ولا تعطه لأحد.', 530, 25, '#555b7a', 600);
  line('إذا ضاع فألغه فوراً من التطبيق أو الإدارة.', 568, 25, '#555b7a', 600);
  return canvas;
}

const load = (ids: string[]) => api.post<PrintCard[]>('/v1/admin/cards/print', { ids });

/** A4, ten cards a page. Only the cards are printed. */
export async function printCards(ids: string[]) {
  const sheet = document.createElement('div');
  sheet.className = 'cards-sheet';
  for (const c of await load(ids)) {
    const img = new Image();
    img.src = (await drawCard(c)).toDataURL('image/png');
    await img.decode();
    sheet.append(img);
  }
  document.querySelector('.cards-sheet')?.remove();
  document.body.append(sheet);
  window.addEventListener('afterprint', () => sheet.remove(), { once: true });
  window.print();
}

export async function downloadCard(id: string) {
  const [c] = await load([id]);
  const a = document.createElement('a');
  a.href = (await drawCard(c!)).toDataURL('image/png');
  a.download = `take5-card-${serialText(c!.serial)}.png`;
  a.click();
}

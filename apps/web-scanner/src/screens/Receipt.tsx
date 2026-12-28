import { useCallback, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Printer } from 'lucide-react';
import { fmtAsset, fmtDateTime, fmtNum, fmtPoints, ic } from '@tf/web-common';
import type { Receipt as R } from '../lib/kitchen';

/** The paper itself: 58 mm roll, 48 mm printable, black only. */
function Paper({ r, copy }: { r: R; copy?: boolean }) {
  return (
    <div className="receipt" dir="rtl">
      <img src="/logo.webp" alt="" />
      <div className="r-c r-b">{r.rest_name}</div>
      {r.branch_name && <div className="r-c">{r.branch_name}</div>}
      <div className="r-c">{r.receipt_no ? <>إيصال رقم <b>{r.receipt_no}</b></> : <>بدون إنترنت · <b className="ltr">{r.offline_code}</b></>}</div>
      {copy && <div className="r-c r-b">*** نسخة ***</div>}
      <hr />
      <div className="r-l"><span>التاريخ</span><span>{fmtDateTime(r.at)}</span></div>
      <div className="r-l"><span>الكاشير</span><span>{r.cashier_name}</span></div>
      <div className="r-l"><span>العميل</span><span>{r.driver_name}</span></div>
      <hr />
      {r.items.map((i, n) => (
        <div key={n} className="r-item">
          <div className="r-b">{i.name_snapshot}</div>
          {r.pay_asset === 'FOOD'
            ? <div className="r-l"><span>{i.extra_qty ? `منها ${fmtNum(i.extra_qty)} زيادة` : 'من الوجبة'}</span><b>× {fmtNum(i.qty)}</b></div>
            : <div className="r-l"><span>{fmtNum(i.qty)} × {fmtAsset(i.unit_price, r.pay_asset)}</span><b>{fmtAsset(i.line_total, r.pay_asset)}</b></div>}
        </div>
      ))}
      <hr />
      <div className="r-l r-total"><span>الإجمالي</span><span>{fmtAsset(r.total, r.pay_asset)}</span></div>
      {r.balance_after != null && <div className="r-l"><span>الرصيد المتبقي</span><span>{fmtPoints(r.balance_after)}</span></div>}
      <hr />
      <div className="r-c">شكراً لزيارتكم</div>
    </div>
  );
}

/** Preview on screen plus a hidden copy that is the only thing printed. Prints once by itself when `auto`. */
export function ReceiptView({ receipt, auto, copy }: { receipt: R; auto?: boolean; copy?: boolean }) {
  const sheet = useRef<HTMLDivElement>(null);
  const printed = useRef(false);
  const print = useCallback(async () => {
    await document.fonts.ready;
    await sheet.current?.querySelector('img')?.decode().catch(() => undefined);
    const paper = sheet.current?.firstElementChild as HTMLElement | null | undefined;
    if (!paper) return; // the screen was closed meanwhile
    // Roll paper has no page height, so the page is made exactly as long as the receipt (1 px = 25.4 / 96 mm).
    const mm = Math.ceil((paper.offsetHeight * 25.4) / 96) + 6;
    let style = document.getElementById('receipt-page');
    if (!style) { style = document.createElement('style'); style.id = 'receipt-page'; document.head.append(style); }
    style.textContent = `@page { size: 58mm ${mm}mm; margin: 0; }`;
    window.print();
  }, []);
  useEffect(() => { if (auto && !printed.current) { printed.current = true; void print(); } }, [auto, print]);
  return (
    <>
      <div className="receipt-preview"><Paper r={receipt} copy={copy} /></div>
      <button className="btn block" onClick={() => void print()}><Printer {...ic} />{auto ? 'طباعة مرة أخرى' : 'طباعة الإيصال'}</button>
      {createPortal(<div className="receipt-sheet" ref={sheet} aria-hidden><Paper r={receipt} copy={copy} /></div>, document.body)}
    </>
  );
}

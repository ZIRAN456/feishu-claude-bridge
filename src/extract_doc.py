import sys
from pathlib import Path

def extract(src: Path, dst_txt: Path) -> str:
    ext = src.suffix.lower()
    if ext == ".pdf":
        import pymupdf
        doc = pymupdf.open(str(src))
        parts = [f"=== PDF: {src.name} (共 {len(doc)} 页) ==="]
        text_len = 0
        for i, page in enumerate(doc, 1):
            txt = page.get_text("text").strip()
            if txt:
                text_len += len(txt)
                parts.append(f"\n--- 第 {i} 页 ---\n{txt}")
        if text_len > 20:
            dst_txt.write_text("\n".join(parts), encoding="utf-8")
            return f"TXT:{dst_txt.name}"
        imgs = []
        for i, page in enumerate(doc[:5], 1):
            pix = page.get_pixmap(dpi=150)
            img_p = src.parent / f"{src.name}.page{i}.png"
            pix.save(str(img_p))
            imgs.append(img_p.name)
        return "IMGS:" + "|".join(imgs) if imgs else "EMPTY"
    if ext == ".docx":
        import docx
        d = docx.Document(str(src))
        parts = [p.text for p in d.paragraphs if p.text.strip()]
        for t in d.tables:
            for row in t.rows:
                parts.append(" | ".join(c.text.strip().replace("\n", " ") for c in row.cells))
        text = "\n".join(parts)
    elif ext in (".xlsx", ".xlsm"):
        import openpyxl
        wb = openpyxl.load_workbook(str(src), data_only=True, read_only=True)
        parts = []
        for name in wb.sheetnames:
            ws = wb[name]
            parts.append(f"=== Sheet: {name} ===")
            for row in ws.iter_rows(values_only=True):
                vals = ["" if v is None else str(v) for v in row]
                if any(vals):
                    parts.append(" | ".join(vals))
        text = "\n".join(parts)
    elif ext == ".pptx":
        import pptx
        prs = pptx.Presentation(str(src))
        parts = []
        for idx, slide in enumerate(prs.slides, 1):
            texts = [sh.text.strip() for sh in slide.shapes if getattr(sh, "has_text_frame", False) and sh.text.strip()]
            if texts:
                parts.append(f"--- Slide {idx} ---\n" + "\n".join(texts))
        text = "\n".join(parts)
    else:
        return "EMPTY"

    if text.strip():
        dst_txt.write_text(text, encoding="utf-8")
        return f"TXT:{dst_txt.name}"
    return "EMPTY"

if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit(2)
    print(extract(Path(sys.argv[1]), Path(sys.argv[2])))

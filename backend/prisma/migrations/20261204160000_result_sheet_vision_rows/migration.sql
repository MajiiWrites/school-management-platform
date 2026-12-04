-- Vision OCR for result sheets (2026-12-04). ADDITIVE ONLY: one nullable
-- column; no existing data touched, no existing column altered.
--
-- The vision path stores the model's structured read as JSON
-- ({engine:'vision', headings, rows, warnings, gate?}) so the review
-- screen shows exactly what the model returned instead of re-parsing
-- raw text through the Tesseract parser (which turned title lines
-- into junk rows). Tesseract sheets leave this column NULL and keep
-- the existing re-parse behaviour byte-identical.
ALTER TABLE "result_sheets" ADD COLUMN "rowsJson" JSONB;

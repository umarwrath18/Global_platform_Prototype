# Pre-fill a country application from a document

Customer Support can type a country application, or pre-fill it from a document and review what
was read. The global merchant details are still typed.

## Sources

| Source | Countries | How it's read |
| --- | --- | --- |
| **Mobi application form** (fillable PDF) | Malaysia, Indonesia, Vietnam | Real: the PDF's form fields are read exactly (no OCR). |
| **SSM company profile** | Malaysia | **Simulated** in this prototype: sample values, clearly labelled. A real build would use a document-AI service. |

- On the application: **Download blank form (PDF)** to send to the merchant, or **Download a filled
  sample** to try the flow. The merchant fills the PDF in any PDF reader and returns it.
- Printouts and scans of the Mobi form have no form fields; the user is asked to upload the filled
  PDF itself or type the details. Password-protected PDFs, another country's form and empty forms
  are refused with a clear message.

## Flow

1. Application (draft or returned) → **Upload Mobi form** or **Upload SSM profile**.
2. **Review what we read** (side sheet), grouped by section: value from the document, confidence
   (*Exact*, *Check*, *Needs review*, with the reason), and what's in the form now.
   - Pre-selected: clear values for empty fields. *Needs review* values and values that would
     replace something different are not selected; the user decides.
   - Identity checks: the company name and registration number in the document are compared with
     the global profile; differences are shown at the top.
   - Normalised values: dates (DD/MM/YYYY → ISO), numbers, registration and account numbers
     (spaces and dashes removed), website (adds https://).
   - The registration number is skipped when it comes from the global profile.
3. **Fill N fields** → the form is filled (director rows are added as needed). Labels show
   **From document**, or **Changed after pre-fill** once edited. For an SSM profile the file can
   also be attached as the *SSM company profile* document.
4. Nothing is saved until **Save draft** / **Submit**, and normal validation applies.

## What Risk sees

The application summary shows *Pre-filled from a document*: file, source, who and when, how many
fields came from it, any identity warnings, and each field changed after pre-fill (document value →
current value). Simulated readings are tagged.

## Technical notes

- `core/merchants/document-prefill.ts`: field catalogue per country, normalising, apply, provenance,
  simulated SSM reading.
- `core/merchants/mobi-form-pdf.ts`: builds and reads the Mobi form with `pdf-lib` (loaded only when
  used). Form ID `MOBI-APP-{country}-v1` in a read-only field and the PDF keywords.
- Stored on the application as `data.extraction` (sanitised by the simulated backend).

'use client';

// Lead CSV controls for the Lead Inbox (2026-12-11): Import and Export.
//
// Import: the browser reads the chosen file as text and POSTs it with the
// page's projectId. The server answers { created, skipped, errors } where each
// error names the line of the file it rejected, so the result opens in a
// dialog instead of a toast that disappears before it can be read.
//
// Export: a plain download of /leads/export.csv scoped to the current project.
// It carries the phone column, which is why the campaign role never sees this
// control (canExportLeads mirrors the server gate).
//
// Both controls are rendered by the page only for the roles that may use them;
// the server remains the boundary.
import { useState } from 'react';

import { Button, Dialog, FileUpload, FileUploadTrigger, toast } from '@paalstack/react-ui';
import { LuDownload, LuUpload } from '@paalstack/react-icons/lu';
import type { LeadImportResult } from '@shadhil/api-types';

import { useExportLeadsCsv, useImportLeads } from '@/hooks/queries/crm';
import { formatImportErrors, importResultHeadline } from '@/lib/lead-csv';

/** The import route accepts a body up to 5 MB; stop a wrong pick before it travels. */
const MAX_IMPORT_BYTES = 5_000_000;

export function LeadImportButton({ projectId }: { projectId: string | null }) {
  const importLeads = useImportLeads();
  const [result, setResult] = useState<LeadImportResult | null>(null);
  const [resultOpen, setResultOpen] = useState(false);

  async function handleFile(file: File) {
    if (projectId === null) {
      toast.error('Open a project before importing leads.');
      return;
    }
    if (file.size > MAX_IMPORT_BYTES) {
      toast.error('That file is larger than 5 MB. Split it and import it in parts.');
      return;
    }
    let csv: string;
    try {
      csv = await file.text();
    } catch {
      toast.error('Could not read that file.');
      return;
    }
    if (csv.trim().length === 0) {
      toast.error('That file is empty.');
      return;
    }
    importLeads.mutate(
      { projectId, csv },
      {
        onSuccess: (data) => {
          setResult(data);
          setResultOpen(true);
        },
        onError: (error) => {
          // Server copy arrives verbatim: the row cap, the role gate, the
          // file shape. Do not replace it with a generic sentence.
          toast.error(error instanceof Error ? error.message : 'Import failed');
        },
      },
    );
  }

  return (
    <>
      {/* A sample the operator can open before their first import (2026-12-13).
          It teaches the header AND the quoting rule - one row carries a comma
          inside a quoted cell - because the failure a spreadsheet actually
          produces is a name like `Ravi, Sr.` split into two columns.

          Ordered before the import trigger: read the shape first, then hand over
          a file, which is the sequence the screen is asking for. */}
      <Button asChild variant="ghost" size="sm" data-qa="lead-csv-sample-link">
        <a href="/samples/leads-import-sample.csv" download>
          Download sample
        </a>
      </Button>

      <FileUpload
        // `contents` keeps the trigger a direct flex item of the header's
        // action row: the root is otherwise a flex column wrapper.
        className="contents"
        dir="ltr"
        label="Import leads from a CSV file"
        accept=".csv,text/csv"
        multiple={false}
        disabled={importLeads.isPending}
        onFileValidate={(file) =>
          file.name.toLowerCase().endsWith('.csv') ? null : 'Choose a .csv file.'
        }
        onFileReject={(_file, message) => {
          toast.error(message);
        }}
        onFileAccept={(file) => {
          void handleFile(file);
        }}
      >
        <FileUploadTrigger asChild>
          <Button
            variant="outline"
            isLoading={importLeads.isPending}
            loadingText="Importing..."
            leftIcon={<LuUpload className="size-4" />}
          >
            Import CSV
          </Button>
        </FileUploadTrigger>
      </FileUpload>

      <Dialog
        open={resultOpen}
        onOpenChange={setResultOpen}
        trigger={null}
        header={{
          title: 'Import finished',
          description: result === null ? undefined : importResultHeadline(result),
        }}
        contentClassName="sm:max-w-md"
        data-qa="leads-import-result-dialog"
        footer={
          <div className="flex w-full justify-end">
            <Button type="button" variant="outline" onClick={() => setResultOpen(false)}>
              Close
            </Button>
          </div>
        }
      >
        {result === null ? null : <ImportResultBody result={result} />}
      </Dialog>
    </>
  );
}

function ImportResultBody({ result }: { result: LeadImportResult }) {
  const errors = formatImportErrors(result.errors);

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-3 gap-2 text-center">
        <div className="rounded-lg border p-2" data-qa="leads-import-created">
          <p className="text-xl font-semibold">{result.created}</p>
          <p className="text-muted-foreground text-xs">Created</p>
        </div>
        <div className="rounded-lg border p-2" data-qa="leads-import-skipped">
          <p className="text-xl font-semibold">{result.skipped}</p>
          <p className="text-muted-foreground text-xs">Skipped</p>
        </div>
        <div className="rounded-lg border p-2" data-qa="leads-import-error-count">
          <p className="text-xl font-semibold">{result.errors.length}</p>
          <p className="text-muted-foreground text-xs">Errors</p>
        </div>
      </div>

      {errors.lines.length > 0 ? (
        <div className="space-y-1">
          <p className="text-sm font-medium">Rows that did not import</p>
          <ul className="max-h-48 space-y-1 overflow-y-auto text-sm" data-qa="leads-import-errors">
            {errors.lines.map((line) => (
              <li key={line} className="text-muted-foreground">
                {line}
              </li>
            ))}
          </ul>
          {errors.hiddenCount > 0 ? (
            <p className="text-muted-foreground text-xs">
              and {errors.hiddenCount} more {errors.hiddenCount === 1 ? 'row' : 'rows'} with errors
            </p>
          ) : null}
        </div>
      ) : null}

      <p className="text-muted-foreground text-xs">
        The file is read line by line. A rejected row never stops the rows after it.
      </p>
    </div>
  );
}

export function LeadExportButton({ projectId }: { projectId: string | null }) {
  const exportCsv = useExportLeadsCsv();

  function handleExport() {
    if (projectId === null) {
      toast.error('Open a project before exporting leads.');
      return;
    }
    exportCsv.mutate(
      { projectId },
      {
        onError: (error) => {
          toast.error(error instanceof Error ? error.message : 'Export failed');
        },
      },
    );
  }

  return (
    <Button
      type="button"
      variant="outline"
      onClick={handleExport}
      disabled={projectId === null}
      isLoading={exportCsv.isPending}
      loadingText="Exporting..."
      leftIcon={<LuDownload className="size-4" />}
      data-qa="leads-export-button"
    >
      Export CSV
    </Button>
  );
}

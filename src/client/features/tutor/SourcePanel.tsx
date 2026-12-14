import { Link } from 'react-router-dom';
import { BookOpenIcon } from 'lucide-react';
import type { BlockPage, Citation } from '@shared/contracts/document';
import { ErrorState, LoadingState } from '@/components/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { SheetBody, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { DocumentBlocks } from '@/features/materials/DocumentView';
import { assetPath, blockPath } from '@/features/materials/Reader';
import { useApi } from '@/lib/data';

/**
 * The cited blocks, read in a sheet beside what cites them in the same renderer as the reader. A
 * tutor reply and the tutor's feedback on an essay paragraph open their sources here.
 */
export function SourcePanel({
  citations,
  index,
  onIndex,
}: {
  citations: Citation[];
  index: number;
  onIndex: (i: number) => void;
}) {
  const c = citations[index];
  const cited = useApi<BlockPage>(
    c ? `/v1/materials/${c.materialId}/versions/${c.versionId}/blocks?ids=${c.blockIds.join(',')}` : null,
  );
  const version = useApi<{ pagination: 'source' | 'slides' | 'converted' | 'none' }>(
    c ? `/v1/materials/${c.materialId}/versions/${c.versionId}` : null,
  );
  return (
    <>
      <SheetHeader>
        <SheetTitle>
          Source {index + 1}
          {citations.length > 1 ? ` of ${citations.length}` : ''}
        </SheetTitle>
      </SheetHeader>
      <SheetBody>
        {citations.length > 1 && (
          <div className="flex gap-1">
            {citations.map((_, i) => (
              <Button
                key={i}
                size="sm"
                variant={i === index ? 'primary' : 'secondary'}
                aria-pressed={i === index}
                onClick={() => onIndex(i)}
              >
                {i + 1}
              </Button>
            ))}
          </div>
        )}
        {cited.isPending ? (
          <LoadingState lines={6} label="Loading source" />
        ) : cited.error ? (
          <ErrorState error={cited.error} onRetry={() => void cited.refetch()} />
        ) : (
          c && (
            <DocumentBlocks
              blocks={cited.data.blocks}
              pagination={version.data?.pagination ?? 'none'}
              assetUrl={assetPath(c.materialId, c.versionId)}
            />
          )
        )}
        {c && (
          <Button asChild variant="secondary" className="self-start">
            <Link to={blockPath(c.materialId, c.versionId, c.blockIds[0])}>
              <BookOpenIcon />
              Open in the reader
            </Link>
          </Button>
        )}
        <Badge variant="outline" className="self-start">
          Exact version cited
        </Badge>
      </SheetBody>
    </>
  );
}

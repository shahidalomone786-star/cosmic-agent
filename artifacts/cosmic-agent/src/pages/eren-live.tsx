import { useParams } from 'wouter';
import { ErenLiveCockpit } from '@/components/eren-live-cockpit';

export default function ErenLivePage({
  user: _user,
}: {
  user: { id: string; email: string };
}) {
  const params = useParams<{ sessionId?: string }>();
  const search = new URLSearchParams(
    typeof window !== 'undefined' ? window.location.search : '',
  );
  const initialSessionId = params.sessionId || search.get('sessionId') || '';
  const initialTaskId = search.get('taskId') || '';

  return (
    <ErenLiveCockpit
      initialSessionId={initialSessionId}
      initialTaskId={initialTaskId}
    />
  );
}

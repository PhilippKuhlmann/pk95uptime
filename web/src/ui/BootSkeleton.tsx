/** Shown until the page's own code and first answer arrive. Styles live in base.css. */
export function BootSkeleton({ variant = 'admin' }: { variant?: 'admin' | 'public' }) {
  if (variant === 'public') {
    return (
      <div className="boot boot-public" aria-busy="true">
        <span className="sr-only">Wird geladen</span>
        <span className="skeleton" style={{ width: '3.5rem', height: '3.5rem', borderRadius: '50%' }} />
        <span className="skeleton" style={{ width: '16rem', maxWidth: '80%', height: '2.25rem' }} />
        <span className="skeleton" style={{ width: '10rem', height: '1rem' }} />
      </div>
    );
  }
  return (
    <div className="boot boot-shell" aria-busy="true">
      <span className="sr-only">Wird geladen</span>
      <div className="boot-sidebar">
        <span className="skeleton" style={{ width: '11rem', height: '1.75rem' }} />
        <span className="skeleton" style={{ width: '7rem', height: '0.875rem' }} />
        <span className="skeleton" style={{ height: '2.125rem', borderRadius: '0.625rem' }} />
        {[0, 1, 2, 3, 4].map((key) => (
          <div className="boot-row" key={key}>
            <span className="skeleton" style={{ width: '1.25rem', height: '1.25rem', borderRadius: '50%' }} />
            <span className="skeleton" style={{ width: `${70 - key * 8}%`, height: '0.875rem' }} />
          </div>
        ))}
      </div>
      <div className="boot-content">
        <span className="skeleton" style={{ width: '55%', height: '2.25rem' }} />
        <span className="skeleton" style={{ width: '13rem', height: '1.875rem', borderRadius: 999 }} />
        <span className="skeleton" style={{ height: '4.5rem', borderRadius: '0.75rem' }} />
        <span className="skeleton" style={{ height: '17rem', borderRadius: '0.75rem' }} />
      </div>
    </div>
  );
}

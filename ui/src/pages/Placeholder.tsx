/** A screen that comes later, from the approved mockups. */
export function Placeholder({ title }: { title: string }) {
  return (
    <>
      <h1>{title}</h1>
      <p className="muted">This screen comes later.</p>
    </>
  );
}

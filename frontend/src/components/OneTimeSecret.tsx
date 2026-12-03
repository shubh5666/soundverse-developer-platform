type OneTimeSecretProps = {
  secret: string;
  title: string;
  onClose: () => void;
};

export function OneTimeSecret({ secret, title, onClose }: OneTimeSecretProps) {
  const copy = async () => {
    await navigator.clipboard.writeText(secret);
  };

  return (
    <div aria-modal="true" className="modal-backdrop" role="dialog" aria-labelledby="secret-title">
      <section className="secret-dialog">
        <p className="eyebrow">Copy it now</p>
        <h2 id="secret-title">{title}</h2>
        <p className="alert warning" role="alert">
          This secret will never be shown again. Store it in your secret manager before closing this window.
        </p>
        <code className="secret-value">{secret}</code>
        <div className="actions">
          <button className="secondary" onClick={() => void copy()} type="button">Copy secret</button>
          <button className="primary" onClick={onClose} type="button">I stored it</button>
        </div>
      </section>
    </div>
  );
}

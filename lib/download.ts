/**
 * Hand a downloaded file to the user. A browser saves it; the native app has no
 * downloads, so it goes to the share sheet where the platform offers one.
 */
export async function saveDownload(blob: Blob, name: string): Promise<void> {
    const native = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean } })
        .Capacitor?.isNativePlatform?.();

    if (native) {
        const file = new File([blob], name, { type: blob.type || 'application/pdf' });
        if (!navigator.canShare?.({ files: [file] })) {
            throw new Error('This device cannot save the file from the app. Download it from CloudTAK in a web browser.');
        }
        try {
            await navigator.share({ files: [file] });
        } catch (err) {
            if (err instanceof Error && err.name === 'AbortError') return;
            throw new Error('Could not share the file. Download it from CloudTAK in a web browser.', { cause: err });
        }
        return;
    }

    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
}

export interface SessionPublisher {
  dispose(): void;
  publish(immediate?: boolean): void;
}

export function createSessionPublisher(onPublish: () => void): SessionPublisher {
  let publishTimer: ReturnType<typeof setTimeout> | undefined;
  let lastPublishedAt = 0;

  return {
    dispose() {
      if (publishTimer) {
        clearTimeout(publishTimer);
        publishTimer = undefined;
      }
    },
    publish(immediate = false) {
      if (publishTimer) {
        clearTimeout(publishTimer);
        publishTimer = undefined;
      }

      if (immediate) {
        lastPublishedAt = Date.now();
        onPublish();
        return;
      }

      const now = Date.now();
      const delay = Math.max(150 - (now - lastPublishedAt), 0);
      if (delay === 0) {
        lastPublishedAt = now;
        onPublish();
        return;
      }

      publishTimer = setTimeout(() => {
        publishTimer = undefined;
        lastPublishedAt = Date.now();
        onPublish();
      }, delay);
    },
  };
}

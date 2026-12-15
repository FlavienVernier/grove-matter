/**
 * Serialises asynchronous operations: a GrovePi command is a write followed
 * by one or more reads, and two commands must never interleave.
 */
export class SerialQueue {
  #tail = Promise.resolve();

  run(task) {
    const result = this.#tail.then(task);
    // Keep the queue alive even when a task fails.
    this.#tail = result.catch(() => {});
    return result;
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

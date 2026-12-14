/** Time-ordered, collision-resistant id (no native crypto dependency). */
let counter = 0;
export function newId(): string {
  counter = (counter + 1) % 0xffff;
  return (
    Date.now().toString(36).padStart(9, '0') +
    counter.toString(36).padStart(4, '0') +
    Math.random().toString(36).slice(2, 10)
  );
}

"use client"; // Error boundaries must be Client Components

// Catches what the (app) error screen cannot: an error thrown by a layout
// itself, such as the team layout failing to load who is signed in. Same
// words and Try again as the team pages' error screen.
export { default } from "./(app)/error";

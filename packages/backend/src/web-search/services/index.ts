import { bocha } from "./bocha.ts";
import { brave } from "./brave.ts";
import { tavily } from "./tavily.ts";

export const services = [brave, tavily, bocha] as const;
export const findService = (id: string | undefined) => services.find((service) => service.id === id);

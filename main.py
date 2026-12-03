from machine import ADC
from time import sleep_ms

sensor = ADC(26)
while True:
    low = high = sensor.read_u16()
    for _ in range(49):
        sleep_ms(2)
        value = sensor.read_u16()
        low = min(low, value)
        high = max(high, value)
    print(high - low)
